// The slowest connection a copy to another device still waits for.
const SLOWEST_BYTES_PER_SECOND = 256 * 1024;
const CONNECT_MS = 25_000;

/** How long a copy of this many bytes to another device may take, in milliseconds. */
export const copyDeadline = (bytes) => CONNECT_MS + Math.ceil(bytes / SLOWEST_BYTES_PER_SECOND) * 1000;
