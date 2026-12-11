// How a plan's figures are written.

export const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${bytes / 1024} KB`);
export const keptText = (days: number | null) => (days === null ? "No limit" : days === 365 ? "1 year" : `${days} days`);
