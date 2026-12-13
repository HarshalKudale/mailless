// The PostSink phone app (repo mailless-app) shows this dashboard in a web view. When it has a settings screen of its own to open, it
// puts a channel of this name on the window; in a browser there is none. Versions from before the rename call it
// MailLessAppSettings, so that name still works.

type Channel = { postMessage(message: string): void };

export const appSettings = (): Channel | undefined => {
  const w = window as { PostSinkAppSettings?: Channel; MailLessAppSettings?: Channel };
  return w.PostSinkAppSettings ?? w.MailLessAppSettings;
};
