// Runs the relay. The manager bot's token comes from the environment only.
// Without it the relay is up but not ready: PzzaCode then offers a user's own bot.
import { createRelay } from "./relay.js";

const token = (process.env.TELEGRAM_MANAGER_TOKEN ?? "").trim();
const relay = createRelay({ token });
relay.server.listen(Number(process.env.PORT) || 3000, () => console.log("Telegram relay is up"));
if (token) void relay.start();
else console.error("Set TELEGRAM_MANAGER_TOKEN to the manager bot's token.");
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { relay.stop(); setTimeout(() => process.exit(0), 1000).unref(); });
