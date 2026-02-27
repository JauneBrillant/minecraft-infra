import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaNode from "aws-cdk-lib/aws-lambda-nodejs";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as path from "path";

export class BlogDiscordBotStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambdaNode.NodejsFunction(this, "DiscordBot", {
      entry: "lambda/index.ts",
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: cdk.Duration.minutes(10),
      bundling: {
        externalModules: [],
        minify: true,
        sourceMap: true,
        format: lambdaNode.OutputFormat.CJS,
        target: "node20",
      },
      environment: {
        DISCORD_APPLICATION_ID: process.env.DISCORD_APPLICATION_ID ?? "",
        DISCORD_PUBLIC_KEY: process.env.DISCORD_PUBLIC_KEY ?? "",
        DISCORD_GUILD_ID: process.env.DISCORD_GUILD_ID ?? "",
        DATA_VOLUME_DEVICE: process.env.DATA_VOLUME_DEVICE ?? "",
        LAUNCH_TEMPLATE_ID: process.env.LAUNCH_TEMPLATE_ID ?? "",
        RCON_PASSWORD: process.env.RCON_PASSWORD ?? "",
        NAME_VALUE: process.env.NAME_VALUE ?? "",
        TAG_KEY: process.env.TAG_KEY ?? "",
        TAG_VALUE: process.env.TAG_VALUE ?? "",
        SERVER_KEY: process.env.SERVER_KEY ?? "",
        SERVER_VALUE: process.env.SERVER_VALUE ?? "",
        DATA_ROLE_KEY: process.env.DATA_ROLE_KEY ?? "",
        DATA_ROLE_VALUE: process.env.DATA_ROLE_VALUE ?? "",
      },
    });

    // 権限の追加
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "ec2:RunInstances",
          "ec2:DescribeInstances",
          "ec2:TerminateInstances",
          "ec2:CreateVolume",
          "ec2:AttachVolume",
          "ec2:DetachVolume",
          "ec2:DeleteVolume",
          "ec2:DescribeVolumes",
          "ec2:CreateSnapshot",
          "ec2:DeleteSnapshot",
          "ec2:DescribeSnapshots",
          "ec2:CreateTags",
          "events:PutEvents",
          "iam:PassRole",
        ],
        resources: [
          "*",
          `arn:aws:events:${this.region}:${this.account}:event-bus/default`,
        ],
      }),
    );

    // スポットインスタンス関連の特殊な権限
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iam:CreateServiceLinkedRole"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "iam:AWSServiceName": [
              "spot.amazonaws.com",
              "spotfleet.amazonaws.com",
            ],
          },
        },
      }),
    );

    // Function URL の作成
    const url = fn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      cors: {
        allowedOrigins: ["*"],
        allowedMethods: [lambda.HttpMethod.ALL],
      },
    });
    new cdk.CfnOutput(this, "FunctionUrl", { value: url.url });

    // --- ここからが infra-stack の大事な設定 ---

    // 1. 手動操作（start/stop）用のルール
    const controlRule = new events.Rule(this, "ControlRule", {
      eventPattern: {
        source: ["minecraft.control"],
        detailType: ["start", "stop"],
      },
    });
    controlRule.addTarget(new targets.LambdaFunction(fn));

    // 2. スポット中断通知を受け取るためのルール
    const spotRule = new events.Rule(this, "SpotInterruptRule", {
      eventPattern: {
        source: ["aws.ec2"],
        detailType: ["EC2 Spot Instance Interruption Warning"],
      },
    });
    spotRule.addTarget(new targets.LambdaFunction(fn));
  }
}
