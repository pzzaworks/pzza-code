import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { HubModal } from "../ui/HubModal";
import { registerAppControlHandler, registerAppControlState } from "../appControlRuntime";
import { Info, ChevronDown, Bell, Blocks, CircleQuestionMark, HardDrive, MessageSquare, Settings, ShieldCheck, Volume2 } from "lucide-react";
import {
  devicePageId, devicePageSection, generalSections, isDeviceSection, securitySections, syncSections,
  type DeviceFocus, type DeviceLinkSection, type DevicePageSection, type GeneralSection, type SecuritySection, type SyncSection,
} from "./settingsSections";
import { refreshDefaultEditor, useDefaultEditor } from "../state/defaultEditor";
import { QuickChatSettings } from "./QuickChat";
import { forwardingSourceId, useForwardConfig } from "../state/forwarding";
import { useRdpConnection } from "./RdpMenu";
import { useStore } from "../state/store";
import { THIS_MAC, type Device } from "../devices";
import { DeviceIcon } from "../ui/DeviceIcon";
import { Segmented } from "../ui/Segmented";
import { HELP_SECTIONS, isHelpTopic, type HelpTopic, type HelpRequest } from "./helpTopics";
import { About, AllDevicesSettings, DeviceLiveSettings, DeviceSettingsPage, HelpContent, HelpNav, McpMenu, ProjectsMenu, SETTINGS_PAGES, SettingsMenu, SetupSettings } from "../lazySurfaces";
import { useSurfacesLoaded } from "../lazySurface";
import { SoundSettings } from "../sound/SoundSettings";
import { NotificationsSettings } from "./Notifications";
// Styles of the pages that load later (see lazySurfaces), kept in the main
// stylesheet in their original cascade order.
import "../ui/Slider.css";
import "../ui/Segmented.css";
import { revealSetting, SettingsSearch } from "./SettingsSearch";
import type { SettingsEntry } from "./settingsIndex";
import "./SettingsHub.css";

const sections = [
  { id: "general", label: "General", icon: Settings },
  { id: "notifications", label: "Notifications", icon: Bell },
  { id: "sounds", label: "Sounds", icon: Volume2 },
  { id: "quick-chat", label: "Quick Chat", icon: MessageSquare },
  { id: "devices", label: "Devices", icon: HardDrive },
  { id: "mcp", label: "Connections", icon: Blocks },
  { id: "security", label: "Security", icon: ShieldCheck },
  { id: "help", label: "Help", icon: CircleQuestionMark },
  { id: "about", label: "About", icon: Info },
] as const;
/**
 * A top-level section, a device's page (`device:<id>`), or one of the ids that
 * open under Devices (live-stats, sync, and the deep links ports, remote and
 * device-health, which open a device's page at that part).
 */
export type SettingsSection = typeof sections[number]["id"] | DeviceLinkSection | DevicePageSection;

type DevicesView = { page: "all" } | { page: "sync" } | { page: "live-stats" } | { page: "device"; deviceId: string; focus?: DeviceFocus };

/** Where a Devices section opens; null outside Devices. A device that is gone falls back to All devices. */
function devicesView(section: SettingsSection, devices: readonly Device[], forwardServerId: string, rdpServerId: string): DevicesView | null {
  if (!isDeviceSection(section)) return null;
  const enabled = devices.filter((device) => !device.disabled);
  const pageOf = (deviceId: string | undefined, focus?: DeviceFocus): DevicesView =>
    deviceId && devices.some((device) => device.id === deviceId) ? { page: "device", deviceId, focus } : { page: "all" };
  if (section === "devices") return { page: "all" };
  if (section === "sync") return { page: "sync" };
  if (section === "live-stats") return { page: "live-stats" };
  // The device whose ports are forwarded here.
  if (section === "ports") return pageOf(forwardingSourceId(forwardServerId, enabled) || undefined, "ports");
  // The saved remote desktop server, else the first remote device.
  if (section === "remote") return pageOf((enabled.find((device) => device.id === rdpServerId && device.id !== THIS_MAC.id) ?? enabled.find((device) => device.id !== THIS_MAC.id))?.id, "remote");
  if (section === "device-health") return pageOf(THIS_MAC.id, "health");
  return pageOf(devicePageId(section) ?? undefined);
}

interface Props {
  open: boolean;
  helpRequest?: HelpRequest;
  syncRequest?: number;
  onSyncingChange?: (syncing: boolean) => void;
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onClose: () => void;
  onOpen: (section: SettingsSection) => void;
}

export function SettingsHub({ open, section, onSectionChange, onOpen, onClose, syncRequest = 0, onSyncingChange, helpRequest }: Props) {
  const devices = useStore((state) => state.devices);
  const forwardServerId = useForwardConfig((state) => state.serverId);
  const rdpServerId = useRdpConnection((state) => state.serverId);
  const view = devicesView(section, devices, forwardServerId, rdpServerId);
  const [generalSection, setGeneralSection] = useState<GeneralSection>("appearance");
  // A section's pages fold away when its open entry is clicked again; another
  // section, or a page opened from elsewhere, shows them again.
  const [folded, setFolded] = useState(false);
  const [securitySection, setSecuritySection] = useState<SecuritySection>("tools");
  // The default editor page shows only where the app can change default apps.
  const editorSupported = useDefaultEditor((state) => !!state.status?.supported);
  const securityPages = securitySections.filter((item) => item.id !== "editor" || editorSupported);
  const securityPage = securityPages.some((item) => item.id === securitySection) ? securitySection : "tools";
  const [notificationPage, setNotificationPage] = useState<"activity" | "preferences">("activity");
  const [helpTopic, setHelpTopic] = useState<HelpTopic>("start");
  useEffect(() => {
    if (helpRequest && isHelpTopic(helpRequest.topic)) setHelpTopic(helpRequest.topic);
  }, [helpRequest]);
  const [syncPage, setSyncPage] = useState<SyncSection>("repositories");
  const [syncVisited, setSyncVisited] = useState(false);
  const [mcpVisited, setMcpVisited] = useState(false);
  // Asks a device page to scroll to its deep-linked part again on every new request.
  const [focusKey, setFocusKey] = useState(0);
  useEffect(() => { setFocusKey((value) => value + 1); }, [section, open]);
  const controlRef = useRef({ open, section, view, generalSection, securityPage, notificationPage, helpTopic, syncPage, onOpen });
  controlRef.current = { open, section, view, generalSection, securityPage, notificationPage, helpTopic, syncPage, onOpen };
  useEffect(() => {
    const staticPages: Partial<Record<SettingsSection, readonly string[]>> = {
      general: generalSections.map(item => item.id), notifications: ["activity", "preferences"],
      security: securitySections.map(item => item.id), sync: syncSections.map(item => item.id),
      mcp: ["mcp"], help: HELP_SECTIONS.flatMap(item => item.topics),
    };
    // A device's page is a page of devices, by device ID.
    const pagesOf = (target: SettingsSection): readonly string[] => target === "devices" ? useStore.getState().devices.map(device => device.id) : staticPages[target] ?? [];
    const cleanups = [
      registerAppControlState("settings", () => {
        const current = controlRef.current;
        const pages: Record<string, readonly string[]> = Object.fromEntries([...sections.map(item => item.id), "sync" as const].map(id => [id, pagesOf(id)]));
        const deviceView = current.view;
        if (deviceView) return {
          open: current.open, section: deviceView.page === "all" || deviceView.page === "device" ? "devices" : deviceView.page, pages,
          page: deviceView.page === "device" ? deviceView.deviceId : deviceView.page === "sync" ? current.syncPage : null,
        };
        return { open: current.open, section: current.section, pages, page: current.section === "general" ? current.generalSection : current.section === "security" ? current.securityPage : current.section === "notifications" ? current.notificationPage : current.section === "help" ? current.helpTopic : current.section === "mcp" ? "mcp" : null };
      }),
      registerAppControlHandler("open_settings", args => {
        let target = args.section as SettingsSection;
        let page = args.page as string | undefined;
        // Security > This device became This Device's page under Devices.
        if (target === "security" && page === "device") { target = "device-health"; page = undefined; }
        if (page !== undefined && !pagesOf(target).includes(page)) {
          throw new Error(target === "devices" ? "Unknown device. Read get_state devices for their IDs." : "Unknown page for this settings section. Read settings.pages for supported pages.");
        }
        if (target === "devices" && page !== undefined) { target = devicePageSection(page); page = undefined; }
        if (page !== undefined) {
          if (target === "general") setGeneralSection(page as GeneralSection);
          if (target === "security") setSecuritySection(page as SecuritySection);
          if (target === "notifications") setNotificationPage(page as "activity" | "preferences");
          if (target === "help") setHelpTopic(page as HelpTopic);
          if (target === "sync") setSyncPage(page as SyncSection);
        }
        setFolded(false);
        controlRef.current.onOpen(target);
        return { section: args.section, page: args.page ?? null, opened: target };
      }),
    ];
    return () => cleanups.forEach(cleanup => cleanup());
  }, []);
  // Every Devices page sits under Devices.
  const parentSection = view ? "devices" : section;
  const deviceNav = !view ? "devices" : view.page === "all" ? "devices" : view.page === "device" ? devicePageSection(view.deviceId) : view.page;
  // Each device's page sits under All devices, shown while it or one of them is open.
  const deviceNavItems: SubnavItem<SettingsSection>[] = [
    {
      id: "devices", label: "All devices",
      children: devices.map((device) => ({ id: devicePageSection(device.id), label: device.name, icon: <DeviceIcon device={device} size={13} />, dim: device.disabled })),
    },
    { id: "sync", label: "Project sync" },
    { id: "live-stats", label: "Live stats" },
  ];
  useEffect(() => { setFolded(false); }, [parentSection, open]);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialog.current?.querySelectorAll(".settings-hub-content, .help-hub-content").forEach((content) => content.scrollTo({ top: 0 }));
  }, [section, generalSection, securityPage, notificationPage, helpTopic, syncPage]);
  useEffect(() => {
    if (open && section === "security") void refreshDefaultEditor();
  }, [open, section]);
  // Settings shows once all of its pages are loaded (usually already, see
  // preloadWhenIdle), so it never opens on an empty page.
  const pagesReady = useSurfacesLoaded(SETTINGS_PAGES, open);
  const shown = open && pagesReady;
  useEffect(() => {
    // Device pages show their part of the last scan, so the one Project sync instance starts with them.
    if ((open && (view?.page === "sync" || view?.page === "device")) || syncRequest > 0) setSyncVisited(true);
    if (open && section === "mcp") setMcpVisited(true);
  }, [open, section, view?.page, syncRequest]);

  const [query, setQuery] = useState("");
  useEffect(() => { if (!open) setQuery(""); }, [open]);
  /** The row to show once its page is drawn: a page's rows can come a moment after it opens. */
  const [wanted, setWanted] = useState<string | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let tries = 0;
    let frame = 0;
    const look = () => { if ((dialog.current && revealSetting(dialog.current, wanted)) || ++tries > 60) setWanted(null); else frame = requestAnimationFrame(look); };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
  }, [wanted]);
  const openFound = (entry: SettingsEntry) => {
    if (entry.section === "general") setGeneralSection(entry.page);
    if (entry.section === "security") setSecuritySection(entry.page);
    if (entry.section === "notifications") setNotificationPage(entry.page);
    setFolded(false);
    onSectionChange(entry.section);
    setWanted(entry.row ? entry.label : null);
  };
  // Pages that bring no heading of their own get one here.
  const pageTitle = section === "general" ? generalSections.find((item) => item.id === generalSection)?.label
    : section === "security" ? securityPages.find((item) => item.id === securityPage)?.label
      : section === "notifications" ? (notificationPage === "activity" ? "Activity" : "Notification preferences")
        : section === "sounds" ? "Sounds" : section === "quick-chat" ? "Quick Chat" : section === "mcp" ? "Connections" : undefined;

  if (!shown && !syncVisited && !mcpVisited && syncRequest === 0) return null;
  const syncShown = shown && view?.page === "sync";
  return (
    <HubModal open={shown} onClose={onClose} title="Settings" icon={Settings} keepMounted dialogRef={dialog} className="settings-hub">
        <div className="settings-hub-layout">
          <nav className="settings-hub-nav" aria-label="Settings sections">
            <SettingsSearch query={query} onQuery={setQuery} onPick={openFound} />
            {query.trim() ? null : sections.map(({ id, label, icon: Icon }) => {
              const active = parentSection === id;
              const hasChildren = ["general", "security", "notifications", "devices", "help"].includes(id);
              const expanded = active && !folded;
              return <div className="settings-nav-group" key={id}>
                <button type="button" aria-current={active && !hasChildren ? "page" : undefined} aria-expanded={hasChildren ? expanded : undefined} className={`settings-hub-link ${active ? "active" : ""}`} onClick={() => { if (active && hasChildren) setFolded(!folded); else onSectionChange(id); }}><Icon size={16} /><span>{label}</span>{hasChildren ? <ChevronDown size={13} className="settings-nav-chevron" /> : null}</button>
                {expanded && id === "general" ? <SettingsSubnav label="General settings" items={generalSections} value={generalSection} onChange={setGeneralSection} /> : null}
                {expanded && id === "security" ? <SettingsSubnav label="Security pages" items={securityPages} value={securityPage} onChange={setSecuritySection} /> : null}
                {expanded && id === "notifications" ? <SettingsSubnav label="Notification pages" items={[{ id: "activity", label: "Activity" }, { id: "preferences", label: "Preferences" }]} value={notificationPage} onChange={setNotificationPage} /> : null}
                {expanded && id === "devices" ? <SettingsSubnav label="Device pages" items={deviceNavItems} value={deviceNav} onChange={onSectionChange} /> : null}
                {expanded && id === "help" ? <HelpNav value={helpTopic} onChange={setHelpTopic} /> : null}
              </div>;
            })}
          </nav>
          <div className="settings-hub-main">
            <div className="settings-hub-content" hidden={shown && section === "help"}>
              {shown && pageTitle ? <h2 className="settings-page-title">{pageTitle}</h2> : null}
              {shown && section === "general" ? <SettingsMenu section={generalSection} /> : null}
              {shown && section === "notifications" ? <NotificationsSettings page={notificationPage} /> : null}
              {shown && section === "sounds" ? <SoundSettings /> : null}
              {shown && section === "security" ? <SetupSettings page={securityPage} /> : null}
              {shown && section === "quick-chat" ? <QuickChatSettings /> : null}
              {shown && view?.page === "all" ? <AllDevicesSettings active={shown} onOpenDevice={(deviceId) => onSectionChange(devicePageSection(deviceId))} /> : null}
              {shown && view?.page === "device" ? <DeviceSettingsPage key={view.deviceId} deviceId={view.deviceId} active={shown} focus={view.focus} focusKey={focusKey} onClose={onClose} onOpenSection={onSectionChange} /> : null}
              {shown && view?.page === "live-stats" ? <DeviceLiveSettings /> : null}
              {/* The same sync instance owns the scan across navigation and closing. */}
              {syncVisited || syncRequest > 0 || syncShown ? <div hidden={!syncShown}>
                <header className="dv-page-head dv-sync-head">
                  <div>
                    <h2>Project sync</h2>
                    <p>Keep the same repositories in the same folder on every device.</p>
                  </div>
                  <Segmented<SyncSection> ariaLabel="Project sync view" size="sm" value={syncPage} options={syncSections.map((item) => ({ value: item.id, label: item.label }))} onChange={setSyncPage} />
                </header>
                <ProjectsMenu active={syncShown} page={syncPage} syncRequest={syncRequest} onSyncingChange={onSyncingChange} />
              </div> : null}
              {mcpVisited || (shown && section === "mcp") ? <div hidden={!shown || section !== "mcp"}><McpMenu /></div> : null}
              {shown && section === "about" ? <About /> : null}
            </div>
            {/* Help has a column of its own: its pages draw other windows of
                the app, which the settings pages' own rules must not reach. */}
            {shown && section === "help" ? <div className="help-hub-content"><HelpContent topic={helpTopic} request={helpRequest} onNavigate={setHelpTopic} /></div> : null}
          </div>
        </div>
    </HubModal>
  );
}

/** A page in a section's subnav; `children` are its own pages, listed under it while it or one of them is open. */
interface SubnavItem<T extends string> { id: T; label: string; icon?: ReactNode; dim?: boolean; children?: readonly SubnavItem<T>[] }

function SettingsSubnav<T extends string>({ label, items, value, onChange }: {
  label: string;
  items: readonly SubnavItem<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const link = ({ id, label: itemLabel, icon, dim }: SubnavItem<T>, nested: boolean) => <button type="button" key={id} aria-current={value === id ? "page" : undefined}
    className={`settings-hub-sublink ${nested ? "is-nested" : ""} ${value === id ? "active" : ""} ${dim ? "is-dim" : ""}`} onClick={() => onChange(id)}>
    {icon ? <span className="settings-hub-subicon" aria-hidden="true">{icon}</span> : null}
    <span className="settings-hub-sublabel">{itemLabel}</span>
  </button>;
  return <div className="settings-nav-children" role="group" aria-label={label}>
    {items.map((item) => {
      const open = !!item.children?.length && (value === item.id || item.children.some(child => child.id === value));
      return <Fragment key={item.id}>
        {link(item, false)}
        {open ? <div className="settings-nav-grandchildren" role="group" aria-label={item.label}>{item.children?.map(child => link(child, true))}</div> : null}
      </Fragment>;
    })}
  </div>;
}
