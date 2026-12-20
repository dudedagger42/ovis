import { FileBusyError, setFilePoolOptions } from "./file-pool.ts";
import { windowsFileUsersAsync } from "./windows-restart-manager.ts";
import { expect, it } from "bun:test";
import { type RestartManagerApi, windowsFileUsers } from "./windows-restart-manager.ts";

it("answers null when a holder query fails", () => {
  const failing: RestartManagerApi = {
    symbols: {
      RmStartSession: (session: Buffer) => { session.writeUInt32LE(1, 0); return 0; },
      RmRegisterResources: () => 0,
      RmGetList: () => 29, // ERROR_WRITE_FAULT
      RmEndSession: () => 0,
    },
  };
  expect(windowsFileUsers(["B"], failing)).toBeNull();
});

it("retries and reallocates when RmGetList returns ERROR_MORE_DATA (234) with growing needed", () => {
  let callIndex = 0;
  const mockApi: RestartManagerApi = {
    symbols: {
      RmStartSession: (session: Buffer) => {
        session.writeUInt32LE(1234, 0);
        return 0;
      },
      RmRegisterResources: () => 0,
      RmGetList: (_handle: number, needed: Buffer, count: Buffer, list: Buffer | null) => {
        callIndex += 1;
        if (callIndex === 1) {
          needed.writeUInt32LE(1, 0);
          return 234;
        }
        if (callIndex === 2) {
          needed.writeUInt32LE(2, 0);
          return 234;
        }
        if (callIndex === 3) {
          needed.writeUInt32LE(2, 0);
          count.writeUInt32LE(2, 0);
          if (list) {
            list.writeUInt32LE(4242, 0);
            list.writeUInt32LE(4243, 668);
          }
          return 0;
        }
        return 0;
      },
      RmEndSession: () => 0,
    },
  };

  const users = windowsFileUsers(["C:\\path\\presence\\test.lock"], mockApi);
  expect(users?.map(({ pid }) => pid)).toEqual([4242, 4243]);
  expect(callIndex).toBe(3);
});

it("asks the Restart Manager on a file thread, and answers nothing when no thread answers", async () => {
  const asked: string[][] = [];
  setFilePoolOptions({ inline: (task) => { asked.push((task as unknown as { paths: string[] }).paths); return [{ pid: 7, started: 9n }]; } });
  try {
    expect(await windowsFileUsersAsync(["a.jsonl"])).toEqual([{ pid: 7, started: 9n }]);
    expect(await windowsFileUsersAsync([])).toEqual([]);
    expect(asked).toEqual([["a.jsonl"]]);
    setFilePoolOptions({ inline: () => { throw new FileBusyError("every file thread is busy"); } });
    expect(await windowsFileUsersAsync(["a.jsonl"])).toBeNull();
  } finally { setFilePoolOptions(); }
});
