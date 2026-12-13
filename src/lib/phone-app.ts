// The PostSink phone app (repo postsink-app) shows this dashboard in a web view. When it has a settings screen of its own to open, it
// puts a channel of this name on the window; in a browser there is none.

type Channel = { postMessage(message: string): void };

export const appSettings = (): Channel | undefined => {
  return (window as { PostSinkAppSettings?: Channel }).PostSinkAppSettings;
};
