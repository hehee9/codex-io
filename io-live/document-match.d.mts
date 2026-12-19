export type DocumentResult =
    | { status: 'found'; url: string; title: string; heading: string; excerpt: string }
    | { status: 'review'; url: string; title: string; reason: string; candidates?: { title: string; url: string }[] };

export function selectDocumentTitle(query: string, titles: string[]): number | null;
export function matchesDocumentHeading(query: string, heading: string): boolean;
