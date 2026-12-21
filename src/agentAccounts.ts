import { useEffect, useState } from "react";
import { sessionAgent, validAgentAccount, type SessionAgentDefinition, type SessionAgentId } from "../server/lib/session-agents.js";
import { fetchAccounts, type Account } from "./serverApi";

// The accounts (config folders) an agent can run with on a device, shared by
// every place that starts an agent: the new-session form, tasks, Quick Chat
// and the handoff dialog. An agent with `account` in the catalog (Claude Code,
// Codex) is started with `env <account env>=<folder>`; the default folder is
// started without it, so "" stands for the default account everywhere.

// One device's list stays fresh for a short while, so forms that open one
// after another, or several pickers in one form, read it once.
const FRESH_MS = 30_000;
const lists = new Map<string, { at: number; list: Promise<Account[]> }>();

/** The accounts on a device ("" is this one); an unreachable device has none. */
export function deviceAccounts(host: string, fresh = false): Promise<Account[]> {
  const cached = lists.get(host);
  if (cached && !fresh && Date.now() - cached.at < FRESH_MS) return cached.list;
  const list = fetchAccounts(host).catch((): Account[] => {
    lists.delete(host);
    return [];
  });
  lists.set(host, { at: Date.now(), list });
  return list;
}

/** A device's accounts, null while they are read (or with no device). */
export function useDeviceAccounts(host: string | null): Account[] | null {
  const [read, setRead] = useState<{ host: string; list: Account[] } | null>(null);
  useEffect(() => {
    if (host === null) return;
    let live = true;
    void deviceAccounts(host).then((list) => { if (live) setRead({ host, list }); });
    return () => { live = false; };
  }, [host]);
  return host !== null && read?.host === host ? read.list : null;
}

/** The catalog agent when it can run with another account folder. */
export function accountAgent(id: SessionAgentId | string | null | undefined): SessionAgentDefinition | undefined {
  const agent = sessionAgent(id);
  return agent?.account ? agent : undefined;
}

const folderName = (dir: string) => dir.slice(dir.lastIndexOf("/") + 1);

/** Whether `dir` is the agent's default folder (~/.claude, ~/.codex). */
export function isDefaultAccount(agent: SessionAgentDefinition, dir: string): boolean {
  return folderName(dir) === agent.account?.folder;
}

/** The agent's accounts on a device, the default folder first, then by name. */
export function accountsForAgent(accounts: readonly Account[], id: SessionAgentId | string | null | undefined): Account[] {
  const agent = accountAgent(id);
  if (!agent) return [];
  return accounts
    .filter((account) => account.provider === agent.id && validAgentAccount(agent, account.dir))
    .sort((a, b) => Number(isDefaultAccount(agent, b.dir)) - Number(isDefaultAccount(agent, a.dir)) || a.label.localeCompare(b.label));
}

/**
 * The account folder an agent is started with for a picked value: undefined
 * for the default account ("" or its own default folder), which needs no
 * variable, and for a folder the agent cannot be started with.
 */
export function launchAccount(id: SessionAgentId | string | null | undefined, dir: string | null | undefined): string | undefined {
  const agent = accountAgent(id);
  if (!agent || !dir || isDefaultAccount(agent, dir) || !validAgentAccount(agent, dir)) return undefined;
  return dir;
}

/** The picker value of an account: "" for the default folder. */
export function accountValue(agent: SessionAgentDefinition, account: Account): string {
  return isDefaultAccount(agent, account.dir) ? "" : account.dir;
}

/** How an account is named: its sign-in email when known, else its folder label. */
export function accountName(account: Account): string {
  return account.email ?? account.label;
}

/** Where an account lives and its plan, for the line under its name. */
export function accountDetail(account: Account): string {
  return [`~/${folderName(account.dir)}`, account.plan].filter(Boolean).join(" · ");
}

export interface AccountOption { value: string; label: string; sub?: string }

/**
 * Picker options for an agent's accounts: the default account first ("",
 * named by its email when the device reports one), then every other folder.
 */
export function accountOptions(id: SessionAgentId | string | null | undefined, accounts: readonly Account[]): AccountOption[] {
  const agent = accountAgent(id);
  if (!agent?.account) return [];
  const own = accountsForAgent(accounts, agent.id);
  const fallback = own.find((account) => isDefaultAccount(agent, account.dir));
  return [
    fallback
      ? { value: "", label: accountName(fallback), sub: `Default · ${accountDetail(fallback)}` }
      : { value: "", label: "Default account", sub: `~/${agent.account.folder}` },
    ...own.filter((account) => account !== fallback).map((account) => ({ value: account.dir, label: accountName(account), sub: accountDetail(account) })),
  ];
}

/** Whether a picker is worth showing: the agent has a second account on the device. */
export function hasAccountChoice(id: SessionAgentId | string | null | undefined, accounts: readonly Account[] | null): boolean {
  return !!accounts && accountOptions(id, accounts).length > 1;
}
