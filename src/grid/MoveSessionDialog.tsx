import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRightLeft, Folder, Loader2, MessagesSquare } from "lucide-react";
import { TerminalIcon } from "../icons/TerminalIcon";
import { Modal } from "../ui/Modal";
import { AsyncButton } from "../ui/AsyncButton";
import { DeviceIcon } from "../ui/DeviceIcon";
import { Select } from "../ui/Select";
import { AgentIcon } from "../icons/AgentIcon";
import { useStore } from "../state/store";
import { notify } from "../state/notifications";
import { deviceHost, deviceNameFor } from "../devices";
import { type HandoffCarry } from "../serverApi";
import { accountAgent, accountName, accountsForAgent, isDefaultAccount, useDeviceAccounts } from "../agentAccounts";
import { AccountSelect } from "../ui/AccountSelect";
import { agentSelectOptions } from "../agentChoices";
import {
  carryChoices, checkHandoff, defaultCarry, defaultTargetAccount, handoffDevices, notifyHandoff, refreshPlan, runHandoff, waitUntilReady,
  type HandoffCheck, type HandoffPhase, type HandoffPlan,
} from "../sessionMove";
import { agentTakesPrompt, sessionAgent, sessionAgentMode, type SessionAgentId } from "../../server/lib/session-agents.js";

const PHASES: Record<HandoffPhase, string> = {
  work: "Carrying the work and the conversation…",
  start: "Starting the new session…",
  verify: "Checking that the agent took over…",
  prompt: "Pointing the agent at its handoff…",
  stop: "Stopping the original session…",
};

const CARRY_LABELS: Record<HandoffCarry, { label: string; sub: string }> = {
  conversation: { label: "Same conversation", sub: "Copied in the agent's own format and reopened by its id" },
  brief: { label: "Handoff brief", sub: "The request, conversation so far, plan and working tree, for the agent to read first" },
  none: { label: "Only the work", sub: "The checkout moves; the shell starts fresh there" },
};

const label = (agent: SessionAgentId | null) => (agent ? sessionAgent(agent)?.label ?? agent : "Terminal");
const since = (at: number) => {
  if (!at) return undefined;
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`;
};

/**
 * Hand a tile's session over to another device, account or agent, or any
 * mix of them: the choice, what travels and what does not, laid out like
 * Settings, then the handoff itself. A busy agent is waited for ("Hand over
 * when idle") instead of being cut off mid-turn.
 */
export function MoveSessionDialog({ tileId, deviceId, onClose }: { tileId: string; deviceId?: string; onClose: () => void }) {
  const devices = useStore((s) => s.devices);
  const title = useStore((s) => s.tileTitles[tileId]);
  const [check, setCheck] = useState<HandoffCheck | null>(null);
  const [targetDeviceId, setTargetDeviceId] = useState<string | null>(deviceId ?? null);
  const [targetAgent, setTargetAgent] = useState<SessionAgentId | null | undefined>(undefined);
  const [targetMode, setTargetMode] = useState<string | null>(null);
  const [accountDir, setAccountDir] = useState<string | null | undefined>(undefined);
  const [carry, setCarry] = useState<HandoffCarry | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [phase, setPhase] = useState<HandoffPhase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const busy = waiting || phase !== null;

  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    void checkHandoff(tileId, abort.signal).then((result) => {
      if (abort.signal.aborted) return;
      setCheck(result);
      if (!result.ok) return;
      // The tile's own device unless the menu picked one; the same agent and mode to start with.
      setTargetDeviceId((current) => current ?? useStore.getState().activeDevices.find((device) => deviceHost(device) === result.plan.host)?.id ?? null);
      setTargetAgent((current) => (current === undefined ? result.plan.agent : current));
      setTargetMode((current) => current ?? result.plan.mode);
      setConversationId(result.plan.conversation?.id ?? null);
    }).catch(() => {
      if (!abort.signal.aborted) setCheck({ ok: false, reason: "Could not read what this session is running." });
    });
    return () => abort.abort();
  }, [tileId]);

  const allDevices = useStore((s) => s.activeDevices);
  const device = allDevices.find((item) => item.id === targetDeviceId);
  const host = device ? deviceHost(device) : null;

  // The target device's accounts for the agents that have them.
  const accounts = useDeviceAccounts(host);

  const basePlan = check?.ok ? check.plan : null;
  // The conversation the user picked among the folder's recent ones.
  const plan: HandoffPlan | null = useMemo(() => {
    if (!basePlan) return null;
    const picked = basePlan.conversations.find((item) => item.id === conversationId);
    return picked && picked.id !== basePlan.conversation?.id ? { ...basePlan, conversation: picked } : basePlan;
  }, [basePlan, conversationId]);

  const agent = targetAgent === undefined ? plan?.agent ?? null : targetAgent;
  const agentAccounts = accountsForAgent(accounts ?? [], agent);
  const accountDefinition = accountAgent(agent);
  const hasAccounts = !!accountDefinition;
  const fallbackAccount = plan && accounts ? defaultTargetAccount(plan, agent, accounts) : null;
  const account = accountDir === undefined ? fallbackAccount : agentAccounts.find((item) => item.dir === accountDir) ?? null;
  const definition = agent ? sessionAgent(agent) : undefined;
  const mode = definition ? sessionAgentMode(definition, agent === plan?.agent || targetMode ? targetMode : undefined) : null;
  const target = device ? { device, agent, mode: mode?.id ?? null, account: hasAccounts ? account : null } : null;
  const choices = plan && target ? carryChoices(plan, target) : null;
  const chosenCarry = carry && choices?.[carry] === null ? carry : plan && target ? defaultCarry(plan, target) : null;

  const run = async () => {
    if (!plan || !target || !chosenCarry) return;
    const abort = new AbortController();
    controller.current = abort;
    setError(null);
    // The new tile is open: the dialog gets out of its way (the agent may ask
    // something there first) and the rest finishes behind it.
    let opened = false;
    try {
      // Read again, however short ago the dialog opened: the agent may have
      // started a turn or another conversation since.
      setWaiting(true);
      const ready = await waitUntilReady(tileId, abort.signal, (next) => { if (next.ok && next.plan.wait) setCheck(next); });
      setWaiting(false);
      if (!ready.ok) { setCheck(ready); return; }
      const current = refreshPlan(plan, ready.plan);
      const full = { ...target, carry: chosenCarry };
      const outcome = await runHandoff(current, full, (next) => {
        if (opened) return;
        opened = next === "verify";
        if (opened) onClose();
        else setPhase(next);
      }, abort.signal);
      notifyHandoff(current, full, outcome);
    } catch (failure) {
      if (abort.signal.aborted) return;
      const message = failure instanceof Error ? failure.message : "Could not hand the session over.";
      if (opened) notify({ category: "app", title: "Handoff needs a look", body: message });
      else setError(message);
    } finally {
      setWaiting(false);
      setPhase(null);
    }
  };

  // Waiting can be called off; a handoff that is copying or starting runs to the end.
  const cancel = () => {
    if (phase !== null) return;
    controller.current?.abort();
    onClose();
  };

  const from = plan ? deviceNameFor(devices, plan.host || undefined) : "";
  const moving = !!plan && host !== null && host !== plan.host;
  // An account agent is not started before the target's accounts are read: it
  // would silently get the default one.
  const readingAccounts = hasAccounts && accounts === null;
  // The account the session runs under, when the target device does not have it.
  const missingAccount = plan && accounts && accountDir === undefined && agent === plan.agent && plan.conversation?.account && !fallbackAccount
    ? `~/${plan.conversation.account.slice(plan.conversation.account.lastIndexOf("/") + 1)}` : null;
  const sameEverything = !!plan && !!target && !moving && agent === plan.agent && (account?.dir ?? null) === (plan.conversation?.account ?? null) && chosenCarry !== "brief";
  // The same agent in the same place, from a brief: a clean conversation that knows the work.
  const startsOver = !!plan?.agent && !!target && !moving && agent === plan.agent && (account?.dir ?? null) === (plan.conversation?.account ?? null) && chosenCarry === "brief";
  const action = !plan || !device ? "" : plan.wait ? "Hand over when idle"
    : moving && agent === plan.agent && chosenCarry !== "brief" ? `Move to ${device.name}` : agent ? `Hand over to ${label(agent)}` : `Move to ${device.name}`;

  return (
    <Modal open onClose={cancel} pending={phase !== null} title="Hand over session" icon={ArrowRightLeft} className="settings-dialog">
      <div className="settings-hub-content">
        {!check ? (
          <p className="pj-scan-status" role="status"><Loader2 size={14} className="sw-spin" /> Checking the session…</p>
        ) : !check.ok ? (
          <p className="set-note" role="alert">{check.reason}</p>
        ) : plan ? (
          <>
            <section className="settings-section">
              <h3>{title ?? plan.session}</h3>
              <div className="settings-row">
                <div className="settings-row-copy">
                  <span>Running now</span>
                  <span className="sync-devices">
                    <span>{plan.agent ? <AgentIcon id={plan.agent} size={13} /> : <TerminalIcon size={13} aria-hidden="true" />} {label(plan.agent)}</span>
                    <span><DeviceIcon host={plan.host} /> {from}</span>
                    <span><Folder size={13} aria-hidden="true" /> {plan.folder}</span>
                  </span>
                </div>
              </div>
              {plan.conversations.length > 1 && !plan.reported ? (
                <div className="settings-form">
                  <label className="settings-field"><span>Conversation</span>
                    <Select value={conversationId ?? ""} ariaLabel="Conversation to hand over" disabled={busy}
                      options={plan.conversations.map((item) => ({ value: item.id, label: item.title || item.id, sub: since(item.lastAt), icon: <MessagesSquare size={13} /> }))}
                      onChange={setConversationId} />
                  </label>
                </div>
              ) : null}
              {plan.agent && !plan.reported && plan.conversation ? (
                <p className="set-note">{label(plan.agent)} does not say which conversation it is in, so the newest one in this folder is used. Pick another if that is not the one.</p>
              ) : null}
            </section>

            <section className="settings-section">
              <h3>Hand over to</h3>
              <div className="settings-form">
                <label className="settings-field"><span>Device</span>
                  <Select value={targetDeviceId ?? ""} ariaLabel="Target device" disabled={busy} placeholder="Choose a device"
                    options={handoffDevices().map((item) => ({ value: item.id, label: item.name, sub: deviceHost(item) === plan.host ? "This session's device" : undefined, icon: <DeviceIcon device={item} /> }))}
                    onChange={(id) => { setTargetDeviceId(id); setAccountDir(undefined); setCarry(null); }} />
                </label>
                <label className="settings-field"><span>Agent</span>
                  <Select value={agent ?? ""} ariaLabel="Target agent" disabled={busy} searchable
                    options={[
                      ...(plan.agent ? [] : [{ value: "", label: "Terminal", icon: <TerminalIcon size={13} /> }]),
                      ...agentSelectOptions().map((option) => ({ ...option, sub: option.value === plan.agent ? "Same agent" : undefined, icon: <AgentIcon id={option.value} size={13} /> })),
                    ]}
                    onChange={(id) => { setTargetAgent(sessionAgent(id)?.id ?? null); setTargetMode(null); setAccountDir(undefined); setCarry(null); }} />
                </label>
                {agent && accountDefinition ? (
                  <label className="settings-field"><span>Account</span>
                    <AccountSelect agent={agent} accounts={accounts} ariaLabel="Target account" className="" disabled={busy}
                      value={account && !isDefaultAccount(accountDefinition, account.dir) ? account.dir : ""}
                      onChange={(dir) => { setAccountDir(dir || null); setCarry(null); }} />
                  </label>
                ) : null}
                {definition && definition.modes.length > 1 ? (
                  <label className="settings-field"><span>Mode</span>
                    <Select value={mode?.id ?? ""} ariaLabel={`${definition.label} mode`} disabled={busy}
                      options={definition.modes.map((item) => ({ value: item.id, label: item.label, sub: item.description }))}
                      onChange={setTargetMode} />
                  </label>
                ) : null}
                {choices ? (
                  <label className="settings-field"><span>Carry</span>
                    <Select value={chosenCarry ?? ""} ariaLabel="What travels" disabled={busy} placeholder="Nothing to hand over"
                      options={(["conversation", "brief", "none"] as const).filter((item) => choices[item] === null).map((item) => ({ value: item, ...CARRY_LABELS[item] }))}
                      onChange={(value) => setCarry(value as HandoffCarry)} />
                  </label>
                ) : null}
              </div>
              {missingAccount ? <p className="set-note" role="note">{device?.name} has no {missingAccount} account, so {label(agent)} starts with the default one there. Pick another above, or sign that account in on {device?.name} first.</p> : null}
              {mode?.approval === "bypass" ? <p className="set-note" role="note">{mode.label} runs every command without asking.</p> : null}
            </section>

            <section className="settings-section">
              <h3>What travels</h3>
              {moving ? (
                <div className="settings-row">
                  <div className="settings-row-copy"><span>Branch, commits and uncommitted files</span><small>To the same place in the home folder on {device?.name}, cloned there if it is missing. Ignored files such as .env stay; Project Sync copies those. Anything {device?.name}'s checkout has of its own is saved as a checkpoint first.</small></div>
                </div>
              ) : null}
              {chosenCarry === "conversation" ? (
                <div className="settings-row">
                  <div className="settings-row-copy"><span>The {label(agent)} conversation</span><small>{agent === "claude" ? "With its subagent transcripts, tool output, file history and todos" : "Its rollout and thread name"}, into {account ? accountName(account) : "the default account"}, reopened in {mode?.label ?? "its"} mode.</small></div>
                </div>
              ) : chosenCarry === "brief" ? (
                <div className="settings-row">
                  <div className="settings-row-copy"><span>A handoff brief for {label(agent)}</span><small>
                    {plan.readable ? `The original request, the ${label(plan.agent)} conversation so far, its plan and the working tree` : "The working tree and the end of the terminal's history"}, written privately on {device?.name}. Secrets are masked.
                    {agent && definition && !agentTakesPrompt(definition) ? ` ${definition.label} takes no starting prompt, so the pointer to the brief is typed in once it runs.` : ` ${label(agent)} starts with a prompt to read it first.`}
                  </small></div>
                </div>
              ) : null}
              {startsOver ? <p className="set-note">Nothing above changed, so {label(agent)} starts over here with a clean conversation. Pick another device, agent or account to hand it over.</p>
                : choices?.conversation && agent === plan.agent && plan.agent && chosenCarry !== "conversation" ? <p className="set-note">{choices.conversation}</p> : null}
              {sameEverything ? <p className="set-note">Choose another device, agent or account to hand the session to.</p> : null}
              <p className="set-note">
                The original session stops only once {agent ? `${label(agent)} is seen running in the new one` : "the new one is open"}, unless it was used meanwhile.
                {plan.agent ? ` Background commands ${label(plan.agent)} started in it stop with it.` : ""}
                {plan.agent && !plan.idleKnown ? ` PzzaCode cannot tell whether ${label(plan.agent)} is mid-turn: let it finish first.` : ""}
              </p>
            </section>
            {plan.wait ? (
              <p className="set-note" role="status">{plan.wait} {waiting ? "Waiting for it to finish…" : "Hand over when idle waits for it to finish, so no turn or subagent is cut off."}</p>
            ) : null}
          </>
        ) : null}
        {phase ? <p className="pj-scan-status" role="status"><Loader2 size={14} className="sw-spin" /> {PHASES[phase]}</p> : null}
        {error ? <p className="set-note" role="alert">{error}</p> : null}
      </div>
      <div className="settings-hub-content settings-dialog-actions">
        <div className="modal-actions">
          <button type="button" className="btn" disabled={phase !== null} onClick={cancel}>{waiting ? "Stop waiting" : "Cancel"}</button>
          {plan && device ? (
            <AsyncButton className="btn btn-accent" loading={busy} disabled={busy || readingAccounts || !chosenCarry || sameEverything} icon={ArrowRightLeft} onClick={() => void run()}>
              {action}
            </AsyncButton>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
