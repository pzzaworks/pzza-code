import { UserRound } from "lucide-react";
import type { SessionAgentId } from "../../server/lib/session-agents.js";
import type { Account } from "../serverApi";
import { accountOptions, accountAgent } from "../agentAccounts";
import { Select } from "./Select";

/**
 * The account an agent starts with, from the accounts its device reports:
 * "" is the default account. Shown by the caller only when there is a choice
 * (hasAccountChoice); `extra` adds options before the accounts, such as
 * Quick Chat's "Automatic".
 */
export function AccountSelect({ agent, accounts, value, onChange, disabled, className = "ns-pill ns-pill-fluid", ariaLabel, extra = [] }: {
  agent: SessionAgentId;
  accounts: readonly Account[] | null;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  extra?: { value: string; label: string; sub?: string }[];
}) {
  const label = accountAgent(agent)?.label ?? "Agent";
  const options = [...extra, ...accountOptions(agent, accounts ?? [])];
  // A picked folder the device no longer reports falls back to the default.
  const shown = options.some((option) => option.value === value) ? value : "";
  return (
    <Select value={shown} disabled={disabled || accounts === null} ariaLabel={ariaLabel ?? `${label} account`} className={className}
      title={`${label} account: ${options.find((option) => option.value === shown)?.label ?? "Default account"}`}
      placeholder={accounts === null ? "Reading accounts…" : undefined}
      onChange={onChange}
      options={options.map((option) => ({ ...option, icon: <UserRound size={13} /> }))} />
  );
}
