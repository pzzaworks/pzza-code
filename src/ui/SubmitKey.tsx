import { CornerDownLeft } from "lucide-react";
import { IS_MAC } from "../shortcuts";

/** The keys that send a form whose text fields take Enter as a new line. */
export function SubmitKey() {
  return <span className="submit-key" aria-hidden="true">{IS_MAC ? "⌘" : "Ctrl"}<CornerDownLeft size={12} strokeWidth={2.2} /></span>;
}
