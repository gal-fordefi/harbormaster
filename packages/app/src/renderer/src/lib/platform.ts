// Platform-aware modifier-key label for kbd hints/tooltips (Board button,
// New task, Start/Await/Done chips, ...). Takes the platform string as a
// parameter (defaulting to `navigator.platform`) so it's unit-testable
// without a DOM/Electron environment.
export function isMacPlatform(platform: string = navigator.platform): boolean {
  return /mac/i.test(platform);
}

/** "⌘" on macOS, "Ctrl+" everywhere else — matches native menu conventions. */
export function modKeyLabel(platform: string = navigator.platform): string {
  return isMacPlatform(platform) ? "⌘" : "Ctrl+";
}

/** The board/workspace toggle: "⌘⇧B" on macOS, "Ctrl+Shift+B" elsewhere. */
export function boardShortcutLabel(
  platform: string = navigator.platform,
): string {
  return isMacPlatform(platform) ? "⌘⇧B" : "Ctrl+Shift+B";
}

/** Hide/show the sidebar: "⌘B" on macOS, "Ctrl+B" elsewhere. */
export function sidebarShortcutLabel(
  platform: string = navigator.platform,
): string {
  return `${modKeyLabel(platform)}B`;
}

/** The Automations page shortcut: "⌘⇧R" on macOS, "Ctrl+Shift+R" elsewhere. */
export function automationsShortcutLabel(
  platform: string = navigator.platform,
): string {
  return isMacPlatform(platform) ? "⌘⇧R" : "Ctrl+Shift+R";
}

/** The Jira page shortcut: "⌘⇧J" on macOS, "Ctrl+Shift+J" elsewhere. */
export function jiraShortcutLabel(
  platform: string = navigator.platform,
): string {
  return isMacPlatform(platform) ? "⌘⇧J" : "Ctrl+Shift+J";
}
