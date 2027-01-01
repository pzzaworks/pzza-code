import type { ComponentProps } from "react";
import { Modal } from "./Modal";
import { useHubStack } from "./hubStack";
import "./HubModal.css";

type Props = Omit<ComponentProps<typeof Modal>, "open" | "size" | "role" | "describedBy"> & { open?: boolean };

/** A dialog people work in rather than answer: one size for all of them, one open at a time (hubStack.ts). */
export function HubModal({ open = true, className = "", ...modal }: Props) {
  useHubStack(open, modal.onClose, modal.pending ?? false);
  return <Modal {...modal} open={open} className={`hub-modal ${className}`} />;
}
