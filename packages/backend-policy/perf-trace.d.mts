export const perfTraceEnabled: boolean;
export function setPerfSink(next: (stage: string, milliseconds: number) => void): void;
export function perfStage(stage: string, milliseconds: number): void;
