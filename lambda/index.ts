import { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { verifyKey } from "discord-interactions";
import fetch from "node-fetch";
import {
  EC2Client,
  RunInstancesCommand,
  DescribeInstancesCommand,
  CreateVolumeCommand,
  AttachVolumeCommand,
  DescribeVolumesCommand,
  DetachVolumeCommand,
  CreateSnapshotCommand,
  DescribeSnapshotsCommand,
  TerminateInstancesCommand,
  Filter,
  Tag,
  CreateTagsCommand,
  DeleteVolumeCommand,
  DeleteSnapshotCommand,
} from "@aws-sdk/client-ec2";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import Rcon from "rcon";
const {
  DISCORD_PUBLIC_KEY,
  DATA_VOLUME_DEVICE,
  LAUNCH_TEMPLATE_ID,
  RCON_PASSWORD = "password",
  NAME_VALUE,
  TAG_KEY,
  TAG_VALUE,
  SERVER_KEY,
  SERVER_VALUE,
  DATA_ROLE_KEY,
  DATA_ROLE_VALUE,
  LOG_LEVEL = "info",
} = process.env;
const ec2 = new EC2Client({});
const eb = new EventBridgeClient({});
// CORSレスポンスヘッダ
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST,OPTIONS",
  "access-control-allow-headers":
    "content-type,x-signature-ed25519,x-signature-timestamp",
};
// JSONレスポンス生成
function json(
  statusCode: number,
  body?: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { ...CORS_HEADERS, "content-type": "application/json" },
    body:
      body !== undefined
        ? typeof body === "string"
          ? body
          : JSON.stringify(body)
        : "",
  };
}

// ログ系ユーティリティ
function logDebug(...args: any[]) {
  if ((LOG_LEVEL ?? "info").toLowerCase() === "debug")
    console.log("[DEBUG]", ...args);
}
function logInfo(...args: any[]) {
  console.log("[INFO]", ...args);
}
function logWarn(...args: any[]) {
  console.warn("[WARN]", ...args);
}
function logError(...args: any[]) {
  console.error("[ERROR]", ...args);
}
// タグ共通
const baseTags = (): Tag[] => [
  { Key: "Name", Value: NAME_VALUE },
  { Key: TAG_KEY, Value: TAG_VALUE },
  { Key: SERVER_KEY, Value: SERVER_VALUE },
];
const dataTags = (): Tag[] => [
  ...baseTags(),
  { Key: DATA_ROLE_KEY, Value: DATA_ROLE_VALUE },
];
const tagFilters = (tags: Tag[]): Filter[] =>
  tags.map((t) => ({ Name: `tag:${t.Key}`, Values: [t.Value!] }));
// ヘッダ名大小区別なし取得
function hget(
  headers: Record<string, string | undefined> | undefined,
  name: string,
) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find(
    (k) => k.toLowerCase() === name.toLowerCase(),
  );
  return key ? headers[key] : undefined;
}
// Discord署名検証
async function verifyDiscordRequest(event: {
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}): Promise<
  { ok: true; rawBody: string } | { ok: false; code: number; msg: string }
> {
  const PUBLIC = DISCORD_PUBLIC_KEY;
  const signature = hget(event.headers, "x-signature-ed25519");
  const timestamp = hget(event.headers, "x-signature-timestamp");
  if (!PUBLIC || !signature || !timestamp) {
    const msg = "missing headers or PUBLIC_KEY";
    logWarn("verifyDiscordRequest:", msg);
    return { ok: false, code: 401, msg };
  }
  const rawBody =
    event.isBase64Encoded && event.body
      ? Buffer.from(event.body, "base64").toString("utf8")
      : (event.body ?? "");
  try {
    const ok = await verifyKey(rawBody, signature, timestamp, PUBLIC);
    if (!ok) return { ok: false, code: 401, msg: "invalid request signature" };
    return { ok: true, rawBody };
  } catch (e: any) {
    logError("verifyDiscordRequest: verifyKey threw", e?.message ?? e);
    return { ok: false, code: 401, msg: "verification error" };
  }
}
// Lambda エントリーポイント
export const handler = async (event: any): Promise<any> => {
  if (event?.headers && event?.body !== undefined) return httpHandler(event);
  return eventHandler(event);
};
// Discord Bot コマンド入口（API Gateway / HTTP）
export const httpHandler = async (
  event: any,
): Promise<APIGatewayProxyStructuredResultV2> => {
  logInfo(
    "httpHandler:",
    "method=",
    event?.requestContext?.http?.method,
    "path=",
    event?.requestContext?.http?.path,
  );
  if (event?.requestContext?.http?.method === "OPTIONS") return json(204, "");
  const verified = await verifyDiscordRequest(event);
  if (!verified.ok) return json(verified.code, { error: verified.msg });
  let interaction: {
    type: number;
    token: string;
    data?: { name: string; options?: { name: string; value: string }[] };
    application_id: string;
  };
  try {
    interaction = JSON.parse(verified.rawBody);
  } catch {
    return json(400, { error: "invalid json" });
  }
  // PING/PONG
  if (interaction.type === 1) return json(200, { type: 1 });
  const hook = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}`;
  const cmd = interaction.data?.name;
  // /hello
  if (cmd === "hello") {
    return json(200, {
      type: 4,
      data: { content: "こんにちは 👋" },
    });
  }
  // /echo
  if (cmd === "echo") {
    const text =
      interaction.data?.options?.find((o) => o.name === "text")?.value ??
      "（echo するテキストがありません）";
    return json(200, {
      type: 4,
      data: { content: `echo: ${text}` },
    });
  }
  // /start, /stop は非同期実行へエンキュー
  if (cmd === "start") await enqueue("start", hook);
  else if (cmd === "stop") await enqueue("stop", hook);
  else logWarn("unknown command", cmd);
  // Deferred response
  return json(200, { type: 5 });
};
// EventBridge 入口（バックグラウンド処理）
export const eventHandler = async (event: any) => {
  logInfo(
    "eventHandler:",
    "source=",
    event?.source,
    "detailType=",
    event?.["detail-type"],
  );
  if (event.source === "minecraft.control") {
    const { action, webhookUrl } = event.detail as {
      action: "start" | "stop";
      webhookUrl: string;
    };
    if (action === "start") {
      try {
        const result = await startNewInstanceFromSnapshot();
        await discordFollowup(
          webhookUrl,
          `起動完了: IP: ${result.publicIp ?? "N/A"}`,
        );
      } catch (e: any) {
        await discordFollowup(webhookUrl, `起動失敗: ${e?.message ?? e}`);
      }
      return;
    }
    if (action === "stop") {
      try {
        await stopInstanceByTag(webhookUrl);
      } catch (e: any) {
        await discordFollowup(webhookUrl, `停止失敗: ${e?.message ?? e}`);
      }
      return;
    }
  }
  // Spot 割り込みイベント
  if (event["detail-type"] === "EC2 Spot Instance Interruption Warning") {
    const iid: string | undefined = event.detail?.["instance-id"];
    if (iid) await handleSpotInterruption(iid);
  }
};
// Discord follow-up メッセージ送信
async function discordFollowup(webhookUrl: string, content: string) {
  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
  } catch (e: any) {
    logWarn("discordFollowup failed:", e?.message ?? e);
  }
}
// EventBridge に制御イベントを送信
async function enqueue(action: "start" | "stop", webhookUrl: string) {
  await eb.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: "minecraft.control",
          DetailType: action,
          Detail: JSON.stringify({ action, webhookUrl }),
        },
      ],
    }),
  );
}
// 最新スナップショット検索（タグベース）
async function findLatestSnapshotIdByTag(): Promise<string | undefined> {
  const res = await ec2.send(
    new DescribeSnapshotsCommand({
      Filters: tagFilters(dataTags()),
      OwnerIds: ["self"],
      MaxResults: 1000,
    }),
  );
  const snaps = (res.Snapshots ?? []).sort(
    (a, b) =>
      new Date(b.StartTime ?? 0).getTime() -
      new Date(a.StartTime ?? 0).getTime(),
  );
  const sid = snaps[0]?.SnapshotId;
  return sid;
}
// シンプルな sleep
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// DescribeInstances での NotFound 判定
const isNotFound = (e: any) =>
  e?.name === "InvalidInstanceID.NotFound" ||
  (typeof e?.message === "string" &&
    e.message.includes("InvalidInstanceID.NotFound"));
// インスタンス状態待ち
async function waitInstanceState(
  instanceId: string,
  target: "running" | "stopped",
) {
  const maxAttempts = 120;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const d = await ec2.send(
        new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
      );
      const st = d.Reservations?.[0]?.Instances?.[0]?.State?.Name;
      logDebug("waitInstanceState:", instanceId, "->", st);
      if (st === target) return;
    } catch (e: any) {
      if (isNotFound(e)) {
        logDebug("waitInstanceState: not found yet, retrying...");
      } else {
        throw e;
      }
    }
    await sleep(Math.min(1000 * (i + 1), 5000));
  }
  throw new Error(`インスタンス状態待機タイムアウト: ${target}`);
}
// RCON で Minecraft サーバーを停止
async function stopMinecraftViaRcon(host: string) {
  return new Promise((resolve, reject) => {
    const conn = new Rcon(host, 25575, RCON_PASSWORD);
    conn.on("auth", () => {
      conn.send("stop");
    });
    conn.on("response", (str) => {
      if (str.includes("Stopping the server")) {
        conn.disconnect();
        resolve("ok");
      }
    });
    conn.on("error", (err) => {
      reject(err);
    });
    conn.connect();
  });
}

// /start 処理
// EC2 を起動 -> 起動完了(IP確定)待ち -> 同じ AZ に EBS を作成 -> アタッチ
async function startNewInstanceFromSnapshot(): Promise<{
  instanceId: string;
  publicIp?: string;
  dataVolumeId?: string;
}> {
  const snapshotId = await findLatestSnapshotIdByTag();
  if (!snapshotId) throw new Error("最新スナップショットが見つかりません");

  // 1. インスタンスを起動
  const out = await ec2.send(
    new RunInstancesCommand({
      LaunchTemplate: { LaunchTemplateId: LAUNCH_TEMPLATE_ID },
      MinCount: 1,
      MaxCount: 1,
      TagSpecifications: [{ ResourceType: "instance", Tags: baseTags() }],
    }),
  );

  const instanceId = out.Instances?.[0]?.InstanceId;
  if (!instanceId) throw new Error("インスタンス起動に失敗");
  logInfo("Instance launched:", instanceId);

  // 2. 状態が 'running' になるまで待機
  // ※ 自作の waitInstanceState でも良いですが、IP割当には少し時間がかかるため、
  // ここで確実に running になるまで待ちます。
  await waitInstanceState(instanceId, "running");

  // 3. パブリックIPとAZが確定するまでリトライ (ここが N/A 回避の肝)
  let publicIp: string | undefined = undefined;
  let az: string | undefined = undefined;

  logInfo("Waiting for Public IP and AZ assignment...");

  // 最大 10回 (約20〜30秒) リトライ
  for (let i = 0; i < 10; i++) {
    const d = await ec2.send(
      new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
    );
    const ni = d.Reservations?.[0]?.Instances?.[0];

    publicIp = ni?.PublicIpAddress;
    az = ni?.Placement?.AvailabilityZone;

    // IP と AZ の両方が取得できたらループを抜ける
    if (publicIp && az) {
      logInfo(`Success: IP=${publicIp}, AZ=${az}`);
      break;
    }

    logInfo(
      `Attempt ${i + 1}: IP is still ${publicIp || "pending..."} / AZ is ${az || "pending..."}`,
    );
    await sleep(3000); // 3秒待機して再試行
  }

  if (!publicIp || !az) {
    throw new Error(
      `リソースの取得に失敗しました。IP: ${publicIp || "N/A"}, AZ: ${az || "N/A"}. ネットワーク設定を確認してください。`,
    );
  }

  // 4. 同じ AZ にスナップショットからデータ EBS を作成
  const created = await ec2.send(
    new CreateVolumeCommand({
      AvailabilityZone: az,
      SnapshotId: snapshotId,
      VolumeType: "gp3",
      TagSpecifications: [{ ResourceType: "volume", Tags: dataTags() }],
    }),
  );

  const dataVolumeId = created.VolumeId!;
  logInfo("Data volume created:", dataVolumeId);

  // 5. Volume が 'available' になるまで待機
  for (let i = 0; i < 40; i++) {
    const dv = await ec2.send(
      new DescribeVolumesCommand({ VolumeIds: [dataVolumeId] }),
    );
    const state = dv.Volumes?.[0]?.State;
    if (state === "available") break;

    if (i === 39) throw new Error("ボリュームが available になりませんでした");
    await sleep(3000);
  }

  // 6. アタッチ
  await ec2.send(
    new AttachVolumeCommand({
      InstanceId: instanceId,
      VolumeId: dataVolumeId,
      Device: DATA_VOLUME_DEVICE,
    }),
  );
  logInfo(`Volume ${dataVolumeId} attached to ${instanceId}`);

  // 7. アタッチ後にタグを更新 (管理用)
  await ec2.send(
    new CreateTagsCommand({
      Resources: [dataVolumeId, instanceId],
      Tags: [{ Key: "AttachedTo", Value: instanceId }, ...dataTags()],
    }),
  );

  return { instanceId, publicIp, dataVolumeId };
}

// /stop 処理
// 対象インスタンスをタグで特定
// RCON で停止
// データ EBS をデタッチ → スナップショット作成 → EBS 削除
// インスタンス Terminate
async function stopInstanceByTag(webhookUrl: string) {
  const res = await ec2.send(
    new DescribeInstancesCommand({
      Filters: [
        ...tagFilters(baseTags()),
        { Name: "instance-state-name", Values: ["running"] },
      ],
    }),
  );
  const inst = res.Reservations?.flatMap((r) => r.Instances ?? [])?.[0];
  if (!inst?.InstanceId) {
    await discordFollowup(webhookUrl, "停止対象が見つかりません");
    return;
  }
  const instanceId = inst.InstanceId;
  // 実行中のデータボリューム（DATA_VOLUME_DEVICE）を拾う
  const volId = inst.BlockDeviceMappings?.find(
    (b) => b.DeviceName === DATA_VOLUME_DEVICE,
  )?.Ebs?.VolumeId;
  if (!volId) throw new Error("データボリュームが見つかりません");
  // RCON で停止（失敗しても続行）
  const publicIp: string = inst.PublicIpAddress || "";
  try {
    await stopMinecraftViaRcon(publicIp);
  } catch (e: any) {
    logWarn("RCON stop failed:", e?.message ?? e);
  }
  // デタッチ → available 待機
  await ec2.send(
    new DetachVolumeCommand({
      VolumeId: volId,
      InstanceId: instanceId,
      Device: DATA_VOLUME_DEVICE,
      Force: true,
    }),
  );
  for (let i = 0; i < 40; i++) {
    const dv = await ec2.send(
      new DescribeVolumesCommand({ VolumeIds: [volId] }),
    );
    if (dv.Volumes?.[0]?.State === "available") break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  // スナップショット作成（タグ付け）→ EBS 削除 → 古いスナップショット削除
  const oldSnapshotId = await findLatestSnapshotIdByTag();
  const snap = await ec2.send(
    new CreateSnapshotCommand({
      VolumeId: volId,
      Description: "minecraft data snapshot",
    }),
  );
  if (snap.SnapshotId)
    await ec2.send(
      new CreateTagsCommand({ Resources: [snap.SnapshotId], Tags: dataTags() }),
    );
  await new Promise((r) => setTimeout(r, 5000));
  await ec2.send(new DeleteVolumeCommand({ VolumeId: volId }));
  await ec2.send(new DeleteSnapshotCommand({ SnapshotId: oldSnapshotId }));
  // インスタンス終了
  await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
  await discordFollowup(
    webhookUrl,
    `停止完了: ${instanceId} / スナップショット作成 ${snap.SnapshotId}`,
  );
}
// Spot 割り込みハンドリング
// 可能なら既存ボリュームを温存 → 代替インスタンスへ再アタッチ
// 失敗時はスナップショット化してから削除
async function handleSpotInterruption(instanceId: string) {
  const di = await ec2.send(
    new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
  );
  const volId = di.Reservations?.[0]?.Instances?.[0]?.BlockDeviceMappings?.find(
    (b) => b.DeviceName === DATA_VOLUME_DEVICE,
  )?.Ebs?.VolumeId;
  if (!volId) return;
  // RCON で停止（失敗しても続行）
  const publicIp: string =
    di.Reservations?.[0]?.Instances?.[0]?.PublicIpAddress || "";
  try {
    await stopMinecraftViaRcon(publicIp);
  } catch (e: any) {
    logWarn("RCON stop failed:", e?.message ?? e);
  }
  // 終了（terminated）まで軽く待つ
  for (let i = 0; i < 60; i++) {
    try {
      const d = await ec2.send(
        new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
      );
      const st = d.Reservations?.[0]?.Instances?.[0]?.State?.Name;
      logDebug("wait instance terminated:", instanceId, "->", st);
      if (st === "terminated") break;
    } catch (e: any) {
      if (isNotFound(e)) {
        logDebug("instance not found -> treat as terminated");
        break;
      }
      throw e;
    }
    await sleep(5000);
  }
  let newInstanceId: string | undefined;
  const oldSnapshotId = await findLatestSnapshotIdByTag();
  try {
    const out = await ec2.send(
      new RunInstancesCommand({
        LaunchTemplate: { LaunchTemplateId: LAUNCH_TEMPLATE_ID },
        MinCount: 1,
        MaxCount: 1,
        TagSpecifications: [{ ResourceType: "instance", Tags: baseTags() }],
      }),
    );
    newInstanceId = out.Instances?.[0]?.InstanceId;
    if (!newInstanceId) throw new Error("代替インスタンス起動に失敗");
    await waitInstanceState(newInstanceId, "running");
    // ボリューム available 待機 → アタッチ
    for (let i = 0; i < 40; i++) {
      const dv = await ec2.send(
        new DescribeVolumesCommand({ VolumeIds: [volId] }),
      );
      if (dv.Volumes?.[0]?.State === "available") break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    await ec2.send(
      new AttachVolumeCommand({
        InstanceId: newInstanceId,
        VolumeId: volId,
        Device: DATA_VOLUME_DEVICE,
      }),
    );
    await ec2.send(
      new CreateTagsCommand({
        Resources: [volId, newInstanceId],
        Tags: [{ Key: "AttachedTo", Value: newInstanceId }, ...dataTags()],
      }),
    );
  } catch (e) {
    // 代替インスタンス起動・アタッチに失敗した場合はスナップショット化してから削除
    try {
      const snap = await ec2.send(
        new CreateSnapshotCommand({
          VolumeId: volId,
          Description: "snapshot on spot failure",
        }),
      );
      if (snap.SnapshotId)
        await ec2.send(
          new CreateTagsCommand({
            Resources: [snap.SnapshotId],
            Tags: dataTags(),
          }),
        );
    } finally {
      await ec2.send(new DeleteVolumeCommand({ VolumeId: volId }));
      await ec2.send(new DeleteSnapshotCommand({ SnapshotId: oldSnapshotId }));
    }
  }
}
