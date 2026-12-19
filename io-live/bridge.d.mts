type ConnectTurnArgs = {
    threadId: string;
    turnId: string;
    namespace: 'computer_io' | 'chrome_io';
    signal: AbortSignal;
    onEnd(error?: Error): void;
    onTurn?(nextTurnId: string): void;
};

type TurnConnection = {
    send(label: string, dataUrl: string): Promise<void>;
    close(): void;
};

export function connectTurn(args: ConnectTurnArgs & { allowLocal?: false }): Promise<TurnConnection>;
export function connectTurn(args: ConnectTurnArgs & { allowLocal: boolean }): Promise<TurnConnection | null>;

export function lookupTransition(threadId: string, turnId: string): Promise<{
    successor: Promise<string | null>;
} | null>;
