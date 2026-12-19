export interface WatchOptions {
    duration_ms?: number;
    max_frames?: number;
    interval_ms?: number;
}

export interface WatchStatus {
    running: boolean;
    sent: number;
    delivery?: 'local';
    reason?: string;
    error?: string;
}

export interface WatchHandle {
    stop(): void;
    status(): WatchStatus;
    wait(): Promise<WatchStatus>;
}

export function startWatch(args: {
    threadId?: string;
    turnId?: string;
    namespace: 'computer_io' | 'chrome_io';
    label: string;
    capture(signal: AbortSignal): Promise<string>;
    waitForChange?(signal: AbortSignal): Promise<string>;
    signal: AbortSignal;
    onTurn?(nextTurnId: string): void;
    onFrame?(label: string, dataUrl: string): void;
    options?: WatchOptions;
}): Promise<WatchHandle>;
