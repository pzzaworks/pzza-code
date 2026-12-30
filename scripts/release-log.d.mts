export interface LoggedRelease { version: string; date: string; title: string; changes: string[] }
export function readReleaseLog(text: string): LoggedRelease[];
export function releaseLog(limit?: number): LoggedRelease[];
