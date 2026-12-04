// Class 3: the spellings of an XDG base variable that Orbit ignores, because each names a folder only relative to the
// reader's own folder or drive (or is a Windows device form), so two processes started in different folders would read
// two different folders. Every reader of an XDG variable is held to this one table.
export function ignoredXdg(platform: NodeJS.Platform = process.platform) {
  return [
    "st",
    "./st",
    "../st",
    "~/st",
    ...(platform === "win32" ? ["/st", "\\st", "C:st", "/c/st", "\\\\?\\C:\\st", "\\\\.\\C:\\st"] : []),
  ]
}
