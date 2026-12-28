import { get } from "./agent.js";

const TURN_ON = "No PzzaCode app window has app control on. Ask the user to turn on Allow app window control in PzzaCode's Settings > Connections.";

/**
 * The app window a tool acts in: the one named, or the only one open. With
 * several open the agent has to choose, so nothing happens in the wrong one.
 */
export async function appClient(clientId, { none = TURN_ON, several = "Several app windows are open. Pass clientId from app_list_clients to choose one." } = {}) {
  const clients = await get("/app/control/clients");
  const list = Array.isArray(clients) ? clients : [];
  if (clientId) return list.find(item => item?.clientId === clientId) ?? { clientId };
  if (!list.length) throw new Error(none);
  if (list.length > 1) throw new Error(several);
  return list[0];
}
