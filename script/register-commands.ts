import fetch from "node-fetch";
import "dotenv/config";
const { DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID } =
  process.env;

if (!DISCORD_APPLICATION_ID)
  throw new Error("DISCORD_APPLICATION_ID is missing");
if (!DISCORD_BOT_TOKEN) throw new Error("DISCORD_BOT_TOKEN is missing");
const apiBase = "https://discord.com/api/v10";
const commands = [
  { name: "hello", description: "挨拶を返します" },
  {
    name: "echo",
    description: "入力したテキストをそのまま返します",
    options: [
      { type: 3, name: "text", description: "返す内容", required: true },
    ],
  },
  {
    name: "start",
    description: "サーバーを起動",
  },
  {
    name: "stop",
    description: "サーバーを停止",
  },
];
async function registerCommands() {
  const url = DISCORD_GUILD_ID
    ? `${apiBase}/applications/${DISCORD_APPLICATION_ID}/guilds/${DISCORD_GUILD_ID}/commands`
    : `${apiBase}/applications/${DISCORD_APPLICATION_ID}/commands`;
  console.log("Registering commands to", url);
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
    },
    body: JSON.stringify(commands),
  });
  if (!res.ok) {
    console.error(await res.text());
    process.exit(1);
  }
  console.log("Registered successfully");
}
registerCommands().catch((e) => {
  console.error(e);
  process.exit(1);
});
