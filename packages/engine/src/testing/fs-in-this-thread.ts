import fs from 'node:fs'
import type { HistoryFs } from '../workspace/history.ts'

function inThisThread<A extends unknown[], R>(call: (...args: A) => R) {
  return async (...args: A) => call(...args)
}

export const FS_IN_THIS_THREAD: HistoryFs = {
  promises: {
    readFile: inThisThread(fs.readFileSync),
    writeFile: inThisThread(fs.writeFileSync),
    unlink: inThisThread(fs.unlinkSync),
    readdir: inThisThread(fs.readdirSync),
    mkdir: inThisThread(fs.mkdirSync),
    rmdir: inThisThread(fs.rmdirSync),
    stat: inThisThread(fs.statSync),
    lstat: inThisThread(fs.lstatSync),
    readlink: inThisThread(fs.readlinkSync),
    symlink: inThisThread(fs.symlinkSync),
    chmod: inThisThread(fs.chmodSync),
  },
}
