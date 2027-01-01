import { Volume2 } from "lucide-react";
import { useState } from "react";
import { VoiceLanguageSelect } from "../ui/DictationLanguageSelect";
import { Segmented } from "../ui/Segmented";
import { Slider } from "../ui/Slider";
import { configureSounds, previewSound, SOUND_VOLUME, useSounds } from "./sounds";
import { SOUND_KINDS, type SoundKind } from "./soundRules";
import "./SoundSettings.css";

const KINDS: Record<SoundKind, { label: string; hint: string }> = {
  open: { label: "PzzaCode opens", hint: "A few small switches, and the room opens" },
  start: { label: "Starts working", hint: "Two switches up" },
  step: { label: "While it works", hint: "Quietly, each with its own: reading, commands, edits, compacting, subagents, errors" },
  done: { label: "Done", hint: "Two switches down, and it rests" },
  asks: { label: "Needs you", hint: "Two switches up, twice, for an approval or a question" },
  failed: { label: "Failed", hint: "Two low switches, and it turns dark" },
  note: { label: "Other notifications", hint: "One switch" },
};

/** Settings, Sounds: what the app, its agents and its notifications sound like. */
export function SoundSettings() {
  const { on, volume, off, voice, language } = useSounds();
  const [hearing, setHearing] = useState<SoundKind | null>(null);
  const listen = (kind: SoundKind) => {
    setHearing(kind);
    void previewSound(kind).catch(() => { /* No audio device. */ }).finally(() => setHearing(null));
  };
  return <div className="settings-page"><section className="settings-section" aria-label="Sounds">
    <div className="settings-row">
      <div className="settings-row-copy"><span>Play sounds</span><small>Hear what your agents and bots are up to; agents differ in pitch. Silent while you dictate and while alerts are paused.</small></div>
      <button type="button" className={`switch ${on ? "switch-on" : ""}`} role="switch" aria-label="Play sounds" aria-checked={on} onClick={() => configureSounds({ on: !on })}><span className="switch-knob" /></button>
    </div>
    {on ? <>
      <div className="settings-row">
        <div className="settings-row-copy"><span>Volume</span></div>
        <Slider label="Sound volume" min={0} max={100} value={volume} snap={{ value: SOUND_VOLUME, within: 3 }} onChange={(value) => configureSounds({ volume: value })} />
      </div>
      <div className="settings-row">
        <div className="settings-row-copy"><span>Voice</span><small>Computer-made, it says when work is done, needs you or failed</small></div>
        <Segmented ariaLabel="Voice" value={voice} onChange={(value) => configureSounds({ voice: value })}
          options={[{ value: "woman", label: "Woman" }, { value: "man", label: "Man" }, { value: "off", label: "Off" }]} />
      </div>
      {voice !== "off" ? <div className="settings-row">
        <div className="settings-row-copy"><span>Voice language</span></div>
        <div className="sound-row-select"><VoiceLanguageSelect value={language} onChange={(value) => configureSounds({ language: value })} /></div>
      </div> : null}
      {SOUND_KINDS.map((kind) => {
        const { label, hint } = KINDS[kind], heard = !off.includes(kind);
        return <div className="settings-row" key={kind}>
          <div className="settings-row-copy"><span>{label}</span><small>{hint}</small></div>
          <div className="sound-row-tools">
            <button type="button" className="icon-btn" title="Listen" aria-label={`Listen to ${label}`} disabled={hearing !== null || volume === 0} onClick={() => listen(kind)}><Volume2 size={14} aria-hidden="true" /></button>
            <button type="button" className={`switch ${heard ? "switch-on" : ""}`} role="switch" aria-label={`Sound: ${label}`} aria-checked={heard}
              onClick={() => configureSounds({ off: heard ? [...off, kind] : off.filter((item) => item !== kind) })}><span className="switch-knob" /></button>
          </div>
        </div>;
      })}
    </> : null}
  </section></div>;
}
