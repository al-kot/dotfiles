export function formatTokens(count: number): string {
	if (count < 1000) return `${count}`;
	if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatResetTime(ms: number): string {
	const minutes = Math.max(0, Math.ceil(ms / 60_000));
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days) return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
	if (hours) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
	return `${minutes}m`;
}

export function formatTokenPair(input: number, output: number): string {
	return `↑${formatTokens(input)} ↓${formatTokens(output)}`;
}
