import { AgentMarkSprite, DOCS_SCENES, TileIconSprite } from "../help/generated/scenes";

// A picture: the buttons it draws are out of reach of the keyboard too.
const still = (node: HTMLElement | null) => node?.setAttribute("inert", "");

/** One of Help's scenes as a picture. The figure class keeps the dialog's own rules out of the windows it draws. */
export function Shot({ scene, focus = "top" }: { scene: string; focus?: "top" | "middle" | "bottom" }) {
  const Scene = DOCS_SCENES[scene];
  return Scene ? <div ref={still} className={`help-figure wn-shot is-${focus}`}><Scene /><AgentMarkSprite /><TileIconSprite /></div> : null;
}
