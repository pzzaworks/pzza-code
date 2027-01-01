import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useAutoGrow } from "../ui/useAutoGrow";
import { confirmAction } from "../ui/ConfirmDialog";
import { ChevronDown, ChevronUp, Pencil, Trash2 } from "lucide-react";
import { draftText, forgetDraftText, keepDraftText, useDraftText } from "../state/draftText";
import { addPrompt, deletePrompt, movePrompt, PROMPT_NAME_MAX, PROMPT_TEXT_MAX, PROMPTS_MAX, updatePrompt, usePrompts, type SavedPrompt } from "../state/prompts";
import { COMMAND_PALETTE_SHORTCUT, IS_MAC } from "../shortcuts";

// Settings, General, Saved prompts: add, edit, reorder and delete the prompts
// offered in the command palette and the broadcast bar.
function PromptForm({ prompt, submitLabel, onDone, onCancel }: {
  prompt?: SavedPrompt; submitLabel: string; onDone: (name: string, text: string) => void; onCancel?: () => void;
}) {
  const draft = `prompt:${prompt?.id ?? "new"}`;
  const [name, setName] = useDraftText(`${draft}:name`, prompt?.name);
  const [text, setText] = useDraftText(`${draft}:text`, prompt?.text);
  const textRef = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(textRef, text, { minLines: 3, maxLines: 14 });
  const [error, setError] = useState<string | null>(null);
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    try {
      onDone(name, text);
      forgetDraftText(`${draft}:name`, `${draft}:text`);
      if (!prompt) { setName(""); setText(""); }
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The prompt could not be saved.");
    }
  };
  const cancel = () => { forgetDraftText(`${draft}:name`, `${draft}:text`); onCancel?.(); };
  // Enter starts a new line, as in any text; with Cmd it saves.
  const onTextKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
    else if (event.key === "Escape" && onCancel) { event.preventDefault(); cancel(); }
  };
  const prefix = prompt ? "Edit" : "New";
  return <form className="settings-form prompt-form" onSubmit={submit} aria-label={prompt ? `Edit ${prompt.name}` : "Add a prompt"}>
    <label className="settings-field">
      <span className="field-label">Name</span>
      <input className="field-input" aria-label={`${prefix} prompt name`} value={name} maxLength={PROMPT_NAME_MAX} placeholder="Write tests" spellCheck={false} data-own-escape={onCancel ? "" : undefined}
        onChange={(event) => { setName(event.target.value); setError(null); }} onKeyDown={(event) => { if (event.key === "Escape" && onCancel) { event.preventDefault(); cancel(); } }} />
    </label>
    <label className="settings-field">
      <span className="field-label">Prompt <span className="field-hint">{IS_MAC ? "⌘↩" : "Ctrl+Enter"} to save</span></span>
      <textarea ref={textRef} className="field-input prompt-text-input" aria-label={`${prefix} prompt text`} value={text} maxLength={PROMPT_TEXT_MAX} rows={3} data-own-escape={onCancel ? "" : undefined}
        placeholder="Write tests for the current changes." onChange={(event) => { setText(event.target.value); setError(null); }} onKeyDown={onTextKey} />
    </label>
    {error ? <p className="prompt-error" role="alert">{error}</p> : null}
    <div className="settings-actions">
      {onCancel ? <button type="button" className="btn btn-sm" onClick={cancel}>Cancel</button> : null}
      <button type="submit" className="btn btn-sm btn-accent" disabled={!name.trim() || !text.trim()}>{submitLabel}</button>
    </div>
  </form>;
}

export function PromptSettings() {
  const prompts = usePrompts((s) => s.prompts);
  const [editing, setEditingId] = useState<string | null>(() => draftText("prompt:editing") ?? null);
  const setEditing = (id: string | null) => { keepDraftText("prompt:editing", id ?? ""); setEditingId(id); };
  // The prompt edited last: its Edit button has the keyboard again afterwards.
  const edited = useRef<string | null>(null);
  const remove = async (prompt: SavedPrompt) => {
    if (await confirmAction({ title: "Delete this prompt?", message: `Delete ${prompt.name}?`, note: "This cannot be undone.", confirmLabel: "Delete prompt", danger: true })) deletePrompt(prompt.id);
  };
  return <section className="set-section settings-section" aria-label="Saved prompts">
    <h3 className="set-title">Saved prompts</h3>
    <p className="set-note prompt-intro">
      Send one to the active tile from the command palette ({COMMAND_PALETTE_SHORTCUT.label}, type “Prompt”), or pick one in the broadcast bar
      to send it to every selected tile. {prompts.length} of {PROMPTS_MAX} saved.
    </p>
    {prompts.length ? <ol className="prompt-list" aria-label="Saved prompts">
      {prompts.map((prompt, index) => <li key={prompt.id} className="prompt-row">
        {editing === prompt.id
          ? <PromptForm prompt={prompt} submitLabel="Save" onDone={(name, text) => { updatePrompt(prompt.id, name, text); setEditing(null); }} onCancel={() => setEditing(null)} />
          : <>
            <div className="prompt-row-body">
              <span className="prompt-row-name">{prompt.name}</span>
              <span className="prompt-row-text" title={prompt.text}>{prompt.text}</span>
            </div>
            <div className="prompt-row-actions">
              <button type="button" className="tile-btn" aria-label={`Move ${prompt.name} up`} title="Move up" disabled={index === 0} onClick={() => movePrompt(prompt.id, -1)}><ChevronUp size={14} aria-hidden="true" /></button>
              <button type="button" className="tile-btn" aria-label={`Move ${prompt.name} down`} title="Move down" disabled={index === prompts.length - 1} onClick={() => movePrompt(prompt.id, 1)}><ChevronDown size={14} aria-hidden="true" /></button>
              <button type="button" className="tile-btn" aria-label={`Edit ${prompt.name}`} title="Edit" autoFocus={edited.current === prompt.id} onClick={() => { edited.current = prompt.id; setEditing(prompt.id); }}><Pencil size={13} aria-hidden="true" /></button>
              <button type="button" className="tile-btn" aria-label={`Delete ${prompt.name}`} title="Delete" onClick={() => void remove(prompt)}><Trash2 size={13} aria-hidden="true" /></button>
            </div>
          </>}
      </li>)}
    </ol> : <p className="set-note">No saved prompts. Add one below.</p>}
    {prompts.length < PROMPTS_MAX
      ? <>
        <h4 className="prompt-add-title">Add a prompt</h4>
        <PromptForm submitLabel="Add prompt" onDone={(name, text) => { addPrompt(name, text); }} />
      </>
      : <p className="set-note">You have {PROMPTS_MAX} prompts, the most that can be kept. Delete one to add another.</p>}
  </section>;
}
