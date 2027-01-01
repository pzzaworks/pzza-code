// Runners for the fixed /bin/sh scripts that move a session's work and hand a
// session over (session-move.js, session-carry.js, session-handoff.js). Each
// script runs on one device, this one or another over ssh, with positional
// arguments only; two of them can be piped device to device without the data
// being stored here.
import { execFile, spawn } from "node:child_process";
import { remoteGitReviewCommand } from "./git-review.js";
import { IS_CLIENT, DEVBOX } from "./config.js";
import { deviceEnv } from "./shell.js";

export const SCRIPT_LIMITS = {
  inspectMs: 60_000,
  transferMs: 15 * 60_000,
  buffer: 1024 * 1024,
  reason: 2000,
};

export class SessionMoveError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

export const RS = "\u001e";
export const CONTROL = /[\u0000-\u001f\u007f]/;
export const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const isLocal = (host) => !host && !IS_CLIENT;

const environment = (host) => deviceEnv(host || (IS_CLIENT ? DEVBOX : ""));

export function scriptCommand(host, script, args) {
  return isLocal(host)
    ? ["/bin/sh", ["-c", script, "pzza-move", ...args]]
    : remoteGitReviewCommand(host, script, args);
}

/**
 * One script, output collected. Resolves { code, stdout, stderr }; rejects
 * only when the device cannot be reached or the script runs too long.
 */
export function runScript(host, script, args, { timeout = SCRIPT_LIMITS.inspectMs, exec = execFile, maxBuffer = SCRIPT_LIMITS.buffer } = {}) {
  const [cmd, cmdArgs] = scriptCommand(host, script, args);
  return new Promise((resolve, reject) => {
    exec(cmd, cmdArgs, { env: environment(host), timeout, maxBuffer, encoding: "buffer" }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (error && (typeof code !== "number" || (code === 255 && !isLocal(host)) || error.killed)) {
        reject(new SessionMoveError(error.killed ? "The device did not answer in time." : "Could not reach the device.", 503));
        return;
      }
      resolve({ code, stdout: Buffer.from(stdout ?? ""), stderr: Buffer.from(stderr ?? "") });
    });
  });
}

/**
 * One script fed `input` on stdin. Resolves { code, stdout }; rejects when the
 * device cannot be reached or the script runs too long.
 */
export function runScriptWithInput(host, script, args, input, { timeout = SCRIPT_LIMITS.inspectMs, spawnImpl = spawn } = {}) {
  const [cmd, cmdArgs] = scriptCommand(host, script, args);
  return new Promise((resolve, reject) => {
    const child = spawnImpl(cmd, cmdArgs, { env: environment(host), stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let size = 0;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.stdout.on("data", (chunk) => { if (size < SCRIPT_LIMITS.buffer) { out.push(chunk); size += chunk.length; } });
    child.stderr.on("data", () => { /* not shown */ });
    child.stdin.on("error", () => { /* the exit code reports a refused write */ });
    child.on("error", () => { clearTimeout(timer); reject(new SessionMoveError("Could not reach the device.", 503)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) { reject(new SessionMoveError("The device did not answer in time.", 503)); return; }
      if (code === 255 && !isLocal(host)) { reject(new SessionMoveError("Could not reach the device.", 503)); return; }
      resolve({ code, stdout: Buffer.concat(out) });
    });
    child.stdin.end(input);
  });
}

/**
 * Streams one script's stdout into another's stdin, on two devices (or the
 * same one twice), never holding more than a pipe buffer here. Resolves both
 * exit codes and the receiver's output; an overrun or timeout stops both sides.
 */
export function pipeScripts(from, to, { limit, timeout = SCRIPT_LIMITS.transferMs, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const [fromCmd, fromArgs] = scriptCommand(from.host, from.script, from.args);
    const [toCmd, toArgs] = scriptCommand(to.host, to.script, to.args);
    const source = spawnImpl(fromCmd, fromArgs, { env: environment(from.host), stdio: ["ignore", "pipe", "pipe"] });
    const target = spawnImpl(toCmd, toArgs, { env: environment(to.host), stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let errText = "";
    let bytes = 0;
    let failure = null;
    let sourceCode = null;
    let targetCode = null;
    // Set when the receiver ended first and the sender was stopped for it:
    // the sender's exit then says nothing, the receiver's code is the reason.
    let sourceStopped = false;
    let done = 0;
    const stop = (reason) => {
      if (!failure) failure = reason;
      source.kill();
      target.kill();
    };
    const timer = setTimeout(() => stop("timeout"), timeout);
    const settle = () => {
      if (++done < 2) return;
      clearTimeout(timer);
      resolve({ sourceCode, targetCode, sourceStopped, failure, stdout: Buffer.concat(out), stderr: errText.trim() });
    };
    source.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) { stop("too-large"); return; }
      // Nobody takes it any more. Still read, or the sender never closes.
      if (targetCode !== null || target.stdin.destroyed) return;
      if (!target.stdin.write(chunk)) {
        source.stdout.pause();
        target.stdin.once("drain", () => source.stdout.resume());
      }
    });
    source.stdout.on("end", () => target.stdin.end());
    source.stderr.on("data", () => { /* git's progress and warnings are not shown */ });
    target.stdin.on("error", () => { /* the receiver's exit code reports a refused write */ });
    target.stdout.on("data", (chunk) => { if (out.reduce((size, part) => size + part.length, 0) < SCRIPT_LIMITS.buffer) out.push(chunk); });
    target.stderr.setEncoding("utf8");
    target.stderr.on("data", (chunk) => { errText = (errText + chunk).slice(-SCRIPT_LIMITS.reason); });
    source.on("error", () => { stop("spawn"); });
    target.on("error", () => { stop("spawn"); });
    source.on("close", (code) => { sourceCode = code; if (code !== 0) target.stdin.end(); settle(); });
    // A full pipe has the sender on hold, and no "drain" comes from a receiver that is gone.
    target.stdin.on("close", () => source.stdout.resume());
    target.on("close", (code) => { targetCode = code ?? -1; source.stdout.resume(); if (sourceCode === null) { sourceStopped = true; source.kill(); } settle(); });
  });
}

/** Whether the sending script itself failed: not when it was only stopped because the receiver had already refused (its own exit code reports why). */
export const senderFailed = (piped) => piped.sourceCode !== 0 && !(piped.sourceStopped && piped.targetCode !== 0);

/** "\x1ename\nbody" records as a Map; a trailing newline printed after a body is dropped. */
export function sections(buffer) {
  const out = new Map();
  for (const record of buffer.toString("utf8").split(RS).slice(1)) {
    const newline = record.indexOf("\n");
    const name = newline < 0 ? record : record.slice(0, newline);
    const body = newline < 0 ? "" : record.slice(newline + 1);
    out.set(name, body.endsWith("\n") ? body.slice(0, -1) : body);
  }
  return out;
}
