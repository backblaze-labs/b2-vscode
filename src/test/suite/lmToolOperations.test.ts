/**
 * Simulator-backed happy-path and security-boundary tests for B2 language model tools.
 *
 * @module test/suite/lmToolOperations
 */

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { BufferSource, type FileVersion } from "@backblaze-labs/b2-sdk";
import { TEMP_DIR_NAME, TEMP_TOOLS_DIR_NAME } from "../../constants";
import { deleteFileOperation } from "../../tools/operations/deleteFile";
import { downloadFileOperation } from "../../tools/operations/downloadFile";
import { getFileInfoOperation } from "../../tools/operations/getFileInfo";
import { listBucketsOperation } from "../../tools/operations/listBuckets";
import { listFilesOperation } from "../../tools/operations/listFiles";
import {
  presignUrlOperation,
  setPresignUrlLateAuthorizationLoggerForTest,
} from "../../tools/operations/presignUrl";
import { MAX_PRESIGN_URL_EXPIRES_IN_SECONDS } from "../../services/shareLinkLimits";
import { uploadFileOperation } from "../../tools/operations/uploadFile";
import type { ToolExtras } from "../../tools/types";
import {
  createSimulatorBucket,
  SIMULATOR_BUCKET_NAME,
  type SimulatorBucketFixture,
} from "../../testSupport/b2Simulator";
import { createDirectorySymlink, createFileSymlink } from "../../testSupport/symlinks";
import type { StandaloneSimulator } from "../../testSupport/standaloneSimulator";
import { tempDir } from "../../testSupport/tempDir";
import { withWorkspaceFolder, withWorkspaceFolders } from "../../testSupport/workspace";
import { sanitizeLocalPathSegment } from "../../services/localPaths";
import { useStandaloneSimulator } from "./standaloneSimulatorHooks";

const REMOTE_PATH = "folder/source file.txt";
const CONTENT = "hello from the simulator";
const TOOLS_TEMP_ROOT = path.join(os.tmpdir(), TEMP_DIR_NAME, TEMP_TOOLS_DIR_NAME);

interface UploadedToolFixture extends SimulatorBucketFixture {
  readonly extras: ToolExtras;
  readonly uploaded: FileVersion;
}

async function createUploadedToolFixture(sim: StandaloneSimulator): Promise<UploadedToolFixture> {
  const fixture = await createSimulatorBucket(sim);
  const uploaded = await fixture.bucket.upload({
    fileName: REMOTE_PATH,
    source: new BufferSource(Buffer.from(CONTENT)),
  });

  return {
    ...fixture,
    extras: { getClient: () => fixture.client },
    uploaded,
  };
}

suite("B2 LM tool operations with simulator", () => {
  const sim = useStandaloneSimulator();

  test("listBuckets returns simulator bucket metadata", async () => {
    const { client } = await createSimulatorBucket(sim());

    const result = await listBucketsOperation.execute({}, { getClient: () => client });

    assert.deepStrictEqual(
      result.buckets.map((bucket) => bucket.name),
      [SIMULATOR_BUCKET_NAME],
    );
    assert.strictEqual(result.count, 1);
  });

  test("uploadFile uploads a local file to B2", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const { client } = await createSimulatorBucket(sim());
    const localPath = path.join(workspaceRoot, "source file.txt");

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.writeFileSync(localPath, CONTENT);

      const uploaded = await withWorkspaceFolder(workspaceRoot, () =>
        uploadFileOperation.execute(
          { localPath: "source file.txt", bucket: SIMULATOR_BUCKET_NAME, remotePath: REMOTE_PATH },
          { getClient: () => client },
        ),
      );

      assert.strictEqual(uploaded.fileName, REMOTE_PATH);
      assert.strictEqual(uploaded.size, Buffer.byteLength(CONTENT));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uploadFile accepts absolute paths inside the first workspace", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const { client } = await createSimulatorBucket(sim());
    const localPath = path.join(workspaceRoot, "source file.txt");

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.writeFileSync(localPath, CONTENT);

      const uploaded = await withWorkspaceFolder(workspaceRoot, () =>
        uploadFileOperation.execute(
          { localPath, bucket: SIMULATOR_BUCKET_NAME, remotePath: REMOTE_PATH },
          { getClient: () => client },
        ),
      );

      assert.strictEqual(uploaded.fileName, REMOTE_PATH);
      assert.strictEqual(uploaded.size, Buffer.byteLength(CONTENT));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uploadFile treats backslashes as workspace-relative separators", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const localPath = path.join(workspaceRoot, "nested", "source.txt");
    const { client } = await createSimulatorBucket(sim());

    try {
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, CONTENT);

      const uploaded = await withWorkspaceFolder(workspaceRoot, () =>
        uploadFileOperation.execute(
          {
            localPath: String.raw`nested\source.txt`,
            bucket: SIMULATOR_BUCKET_NAME,
            remotePath: REMOTE_PATH,
          },
          { getClient: () => client },
        ),
      );

      assert.strictEqual(uploaded.fileName, REMOTE_PATH);
      assert.strictEqual(uploaded.size, Buffer.byteLength(CONTENT));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uploadFile rejects files under another tools temp session", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const toolsSourcePath = path.join(TOOLS_TEMP_ROOT, "other-session", "secret.txt");
    const { client } = await createSimulatorBucket(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(path.dirname(toolsSourcePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(toolsSourcePath, CONTENT);

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            uploadFileOperation.execute(
              {
                localPath: toolsSourcePath,
                bucket: SIMULATOR_BUCKET_NAME,
                remotePath: REMOTE_PATH,
              },
              { getClient: () => client },
            ),
          /localPath must (stay within the current workspace|not contain path traversal segments)/i,
        ),
      );
    } finally {
      fs.rmSync(TOOLS_TEMP_ROOT, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uploadFile rejects absolute paths outside the workspace", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const outsideRoot = path.join(dir, "outside");
    const localPath = path.join(outsideRoot, "secret.txt");
    const { client } = await createSimulatorBucket(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });
      fs.writeFileSync(localPath, "secret");

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            uploadFileOperation.execute(
              { localPath, bucket: SIMULATOR_BUCKET_NAME, remotePath: "loot/secret.txt" },
              { getClient: () => client },
            ),
          /localPath must (stay within the current workspace|not contain path traversal segments)/i,
        ),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uploadFile rejects workspace-relative traversal outside the workspace", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const localPath = path.join(dir, "secret.txt");
    const { client } = await createSimulatorBucket(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.writeFileSync(localPath, "secret");

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            uploadFileOperation.execute(
              { localPath: "../secret.txt", bucket: SIMULATOR_BUCKET_NAME },
              { getClient: () => client },
            ),
          /localPath must (stay within the current workspace|not contain path traversal segments)/i,
        ),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uploadFile rejects workspace-relative paths through workspace symlinks", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const outsideRoot = path.join(dir, "outside");
    const symlinkPath = path.join(workspaceRoot, "link");
    const localPath = path.join(outsideRoot, "secret.txt");
    const { client } = await createSimulatorBucket(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });
      fs.writeFileSync(localPath, "secret");
      if (!createDirectorySymlink(outsideRoot, symlinkPath)) {
        return;
      }

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            uploadFileOperation.execute(
              { localPath: path.join("link", "secret.txt"), bucket: SIMULATOR_BUCKET_NAME },
              { getClient: () => client },
            ),
          /localPath must stay within the current workspace|localPath resolves outside the open workspace/i,
        ),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uploadFile rejects a source swapped to an outside symlink after validation", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const outsideRoot = path.join(dir, "outside");
    const localPath = path.join(workspaceRoot, "export.txt");
    const outsidePath = path.join(outsideRoot, "id_ed25519");
    const { bucket, client } = await createSimulatorBucket(sim());
    const originalOpen = fs.promises.open;
    const mutableFs = fs.promises as unknown as { open: typeof fs.promises.open };
    let swapped = false;

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });
      fs.writeFileSync(localPath, "safe");
      fs.writeFileSync(outsidePath, "secret");
      const symlinkCheck = path.join(dir, "file-symlink-check");
      if (!createFileSymlink(outsidePath, symlinkCheck)) {
        return;
      }
      fs.unlinkSync(symlinkCheck);
      const authorizedPath = fs.realpathSync(localPath);

      mutableFs.open = (async (...args: Parameters<typeof fs.promises.open>) => {
        if (!swapped && path.resolve(String(args[0])) === path.resolve(localPath)) {
          swapped = true;
          fs.rmSync(authorizedPath, { force: true });
          if (!createFileSymlink(outsidePath, authorizedPath)) {
            throw new Error("File symlink creation became unavailable.");
          }
        }
        return originalOpen(...args);
      }) as typeof fs.promises.open;

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            uploadFileOperation.execute(
              { localPath: "export.txt", bucket: SIMULATOR_BUCKET_NAME, remotePath: "loot.txt" },
              { getClient: () => client },
            ),
          /changed after workspace authorization|ELOOP|symbolic link|real file/i,
        ),
      );

      assert.strictEqual(swapped, true);
      assert.strictEqual(await bucket.getFileInfoByName("loot.txt"), null);
    } finally {
      mutableFs.open = originalOpen;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listFiles returns uploaded files under a prefix", async () => {
    const { extras } = await createUploadedToolFixture(sim());

    const result = await listFilesOperation.execute(
      { bucket: SIMULATOR_BUCKET_NAME, prefix: "folder/", limit: 10 },
      extras,
    );

    assert.deepStrictEqual(
      result.files.map((file) => file.name),
      [REMOTE_PATH],
    );
    assert.strictEqual(result.truncated, false);
  });

  test("getFileInfo returns uploaded file metadata", async () => {
    const { extras, uploaded } = await createUploadedToolFixture(sim());

    const info = await getFileInfoOperation.execute(
      { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH },
      extras,
    );

    assert.strictEqual(info.fileName, REMOTE_PATH);
    assert.strictEqual(info.fileId, uploaded.fileId);
    assert.strictEqual(info.size, Buffer.byteLength(CONTENT));
  });

  test("downloadFile writes the requested B2 object to localPath", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const { extras } = await createUploadedToolFixture(sim());
    const downloadPath = path.join(workspaceRoot, "downloads", "source file.txt");

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      const downloaded = await withWorkspaceFolder(workspaceRoot, () =>
        downloadFileOperation.execute(
          {
            bucket: SIMULATOR_BUCKET_NAME,
            path: REMOTE_PATH,
            localPath: path.join("downloads", "source file.txt"),
          },
          extras,
        ),
      );

      assert.strictEqual(downloaded.localPath, path.join("downloads", "source file.txt"));
      assert.strictEqual(downloaded.size, Buffer.byteLength(CONTENT));
      assert.strictEqual(fs.readFileSync(downloadPath, "utf8"), CONTENT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile accepts absolute paths inside the first workspace", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const { extras } = await createUploadedToolFixture(sim());
    const downloadPath = path.join(workspaceRoot, "downloads", "source file.txt");

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      const downloaded = await withWorkspaceFolder(workspaceRoot, () =>
        downloadFileOperation.execute(
          {
            bucket: SIMULATOR_BUCKET_NAME,
            path: REMOTE_PATH,
            localPath: downloadPath,
          },
          extras,
        ),
      );

      assert.strictEqual(downloaded.localPath, path.join("downloads", "source file.txt"));
      assert.strictEqual(downloaded.size, Buffer.byteLength(CONTENT));
      assert.strictEqual(fs.readFileSync(downloadPath, "utf8"), CONTENT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile accepts absolute paths inside the extension tools temp root", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const { extras } = await createUploadedToolFixture(sim());
    const downloadPath = path.join(TOOLS_TEMP_ROOT, `download-${Date.now()}.txt`);

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(TOOLS_TEMP_ROOT, { recursive: true, mode: 0o700 });
      fs.chmodSync(TOOLS_TEMP_ROOT, 0o700);

      const downloaded = await withWorkspaceFolder(workspaceRoot, () =>
        downloadFileOperation.execute(
          {
            bucket: SIMULATOR_BUCKET_NAME,
            path: REMOTE_PATH,
            localPath: downloadPath,
          },
          extras,
        ),
      );

      assert.strictEqual(downloaded.localPath, downloadPath);
      assert.strictEqual(downloaded.size, Buffer.byteLength(CONTENT));
      assert.strictEqual(fs.readFileSync(downloadPath, "utf8"), CONTENT);
    } finally {
      fs.rmSync(downloadPath, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile does not re-encode resolved localPath segments", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const { extras } = await createUploadedToolFixture(sim());
    const encodedLikeSegment = "__b2_existing.txt";
    const expectedSegment = sanitizeLocalPathSegment(encodedLikeSegment);
    const doubleEncodedSegment = sanitizeLocalPathSegment(expectedSegment);
    const expectedRelativePath = path.join("downloads", expectedSegment);

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      const downloaded = await withWorkspaceFolder(workspaceRoot, () =>
        downloadFileOperation.execute(
          {
            bucket: SIMULATOR_BUCKET_NAME,
            path: REMOTE_PATH,
            localPath: path.join("downloads", encodedLikeSegment),
          },
          extras,
        ),
      );

      assert.strictEqual(downloaded.localPath, expectedRelativePath);
      assert.strictEqual(
        fs.readFileSync(path.join(workspaceRoot, expectedRelativePath), "utf8"),
        CONTENT,
      );
      assert.strictEqual(
        fs.existsSync(path.join(workspaceRoot, "downloads", doubleEncodedSegment)),
        false,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile rejects control characters in remote object names before B2 calls", async () => {
    let bucketLookupRequested = false;
    const client = {
      async getBucket() {
        bucketLookupRequested = true;
        throw new Error("bucket lookup should not run");
      },
    };

    await assert.rejects(
      () =>
        downloadFileOperation.execute(
          { bucket: SIMULATOR_BUCKET_NAME, path: "folder/bad\u0085name.txt" },
          { getClient: () => client as never },
        ),
      /control characters/i,
    );
    assert.strictEqual(bucketLookupRequested, false);
  });

  test("downloadFile rejects sensitive workspace destinations before B2 calls", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    let bucketLookupRequested = false;
    const client = {
      async getBucket() {
        bucketLookupRequested = true;
        throw new Error("bucket lookup should not run");
      },
    };
    const cases: Array<{ remotePath: string; localPath?: string; expectedPath: string }> = [
      { remotePath: "updates/.npmrc", expectedPath: path.join(workspaceRoot, ".npmrc") },
      {
        remotePath: REMOTE_PATH,
        localPath: ".env",
        expectedPath: path.join(workspaceRoot, ".env"),
      },
      {
        remotePath: REMOTE_PATH,
        localPath: ".b2_account_info",
        expectedPath: path.join(workspaceRoot, ".b2_account_info"),
      },
      {
        remotePath: REMOTE_PATH,
        localPath: path.join(".config", "b2", "account_info"),
        expectedPath: path.join(workspaceRoot, ".config", "b2", "account_info"),
      },
      {
        remotePath: REMOTE_PATH,
        localPath: "id_ed25519",
        expectedPath: path.join(workspaceRoot, "id_ed25519"),
      },
      {
        remotePath: REMOTE_PATH,
        localPath: "client.pem",
        expectedPath: path.join(workspaceRoot, "client.pem"),
      },
      {
        remotePath: REMOTE_PATH,
        localPath: "client.key",
        expectedPath: path.join(workspaceRoot, "client.key"),
      },
    ];

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      for (const entry of cases) {
        await withWorkspaceFolder(workspaceRoot, () =>
          assert.rejects(
            () =>
              downloadFileOperation.execute(
                {
                  bucket: SIMULATOR_BUCKET_NAME,
                  path: entry.remotePath,
                  ...(entry.localPath !== undefined ? { localPath: entry.localPath } : {}),
                },
                { getClient: () => client as never },
              ),
            /sensitive workspace path/i,
          ),
        );
        assert.strictEqual(fs.existsSync(entry.expectedPath), false);
      }

      assert.strictEqual(bucketLookupRequested, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile rejects known objects over the LM byte limit before streaming", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const destinationPath = path.join(workspaceRoot, "oversized.bin");
    let canceled = false;
    const bucket = {
      async download() {
        return {
          headers: { contentLength: 512 * 1024 * 1024 + 1 },
          body: new ReadableStream<Uint8Array>({
            cancel() {
              canceled = true;
            },
          }),
        };
      },
    };
    const client = {
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            downloadFileOperation.execute(
              {
                bucket: SIMULATOR_BUCKET_NAME,
                path: "oversized.bin",
                localPath: "oversized.bin",
              },
              { getClient: () => client as never },
            ),
          /512 MiB|configured size limit/i,
        ),
      );

      assert.strictEqual(canceled, true);
      assert.strictEqual(fs.existsSync(destinationPath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile rejects absolute paths outside the workspace", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const outsideRoot = path.join(dir, "outside");
    const escapePath = path.join(outsideRoot, "escape.txt");
    const { extras } = await createUploadedToolFixture(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            downloadFileOperation.execute(
              {
                bucket: SIMULATOR_BUCKET_NAME,
                path: REMOTE_PATH,
                localPath: escapePath,
              },
              extras,
            ),
          /localPath must stay within the current workspace or extension tools temporary directory/i,
        ),
      );

      assert.strictEqual(fs.existsSync(escapePath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile rejects absolute paths even inside a secondary workspace folder", async () => {
    const dir = tempDir();
    const firstWorkspace = path.join(dir, "workspace-a");
    const secondWorkspace = path.join(dir, "workspace-b");
    const downloadPath = path.join(secondWorkspace, "downloads", "source file.txt");
    const { extras } = await createUploadedToolFixture(sim());

    try {
      fs.mkdirSync(firstWorkspace, { recursive: true });
      fs.mkdirSync(secondWorkspace, { recursive: true });

      await withWorkspaceFolders([firstWorkspace, secondWorkspace], () =>
        assert.rejects(
          () =>
            downloadFileOperation.execute(
              { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, localPath: downloadPath },
              extras,
            ),
          /localPath must stay within the current workspace or extension tools temporary directory/i,
        ),
      );

      assert.strictEqual(fs.existsSync(downloadPath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile rejects workspace-relative traversal outside the workspace", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const escapePath = path.join(dir, "escape.txt");
    const { client } = await createSimulatorBucket(sim());
    const extras: ToolExtras = { getClient: () => client };

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            downloadFileOperation.execute(
              {
                bucket: SIMULATOR_BUCKET_NAME,
                path: REMOTE_PATH,
                localPath: "../escape.txt",
              },
              extras,
            ),
          /localPath must stay within the current workspace/i,
        ),
      );

      assert.strictEqual(fs.existsSync(escapePath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile rejects workspace-relative paths through workspace symlinks", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const outsideRoot = path.join(dir, "outside");
    const symlinkPath = path.join(workspaceRoot, "link");
    const escapePath = path.join(outsideRoot, "outside.txt");
    const { extras } = await createUploadedToolFixture(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });
      if (!createDirectorySymlink(outsideRoot, symlinkPath)) {
        return;
      }

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            downloadFileOperation.execute(
              {
                bucket: SIMULATOR_BUCKET_NAME,
                path: REMOTE_PATH,
                localPath: path.join("link", "outside.txt"),
              },
              extras,
            ),
          /localPath must stay within the current workspace|Workspace download directory must be a real directory|symlink/i,
        ),
      );

      assert.strictEqual(fs.existsSync(escapePath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile rejects a destination parent swapped to an outside symlink", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const outsideRoot = path.join(dir, "outside");
    const destinationParent = path.join(workspaceRoot, "downloads");
    const escapePath = path.join(outsideRoot, "payload.plist");
    let swapped = false;
    const bucket = {
      async download() {
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              if (!swapped) {
                swapped = true;
                fs.rmSync(destinationParent, { recursive: true, force: true });
                createDirectorySymlink(outsideRoot, destinationParent);
              }
              controller.enqueue(Buffer.from(CONTENT));
              controller.close();
            },
          }),
        };
      },
    };
    const client = {
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    try {
      fs.mkdirSync(destinationParent, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });
      const symlinkCheck = path.join(dir, "symlink-check");
      if (!createDirectorySymlink(outsideRoot, symlinkCheck)) {
        return;
      }
      fs.unlinkSync(symlinkCheck);

      await withWorkspaceFolder(workspaceRoot, () =>
        assert.rejects(
          () =>
            downloadFileOperation.execute(
              {
                bucket: SIMULATOR_BUCKET_NAME,
                path: REMOTE_PATH,
                localPath: path.join("downloads", "payload.plist"),
              },
              { getClient: () => client as never },
            ),
          /Workspace download directory must be a real directory|outside the allowed root|symlink/i,
        ),
      );

      assert.strictEqual(swapped, true);
      assert.strictEqual(fs.existsSync(escapePath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile allows in-workspace names that start with two dots", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const expectedPath = path.join(workspaceRoot, "..notes.txt");
    const { extras } = await createUploadedToolFixture(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      const downloaded = await withWorkspaceFolder(workspaceRoot, () =>
        downloadFileOperation.execute(
          {
            bucket: SIMULATOR_BUCKET_NAME,
            path: REMOTE_PATH,
            localPath: "..notes.txt",
          },
          extras,
        ),
      );

      assert.strictEqual(downloaded.localPath, "..notes.txt");
      assert.strictEqual(fs.readFileSync(expectedPath, "utf8"), CONTENT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloadFile normalizes dot segments in relative localPath", async () => {
    const dir = tempDir();
    const workspaceRoot = path.join(dir, "workspace");
    const expectedPath = path.join(workspaceRoot, "downloads", "payload.txt");
    const { extras } = await createUploadedToolFixture(sim());

    try {
      fs.mkdirSync(workspaceRoot, { recursive: true });

      const downloaded = await withWorkspaceFolder(workspaceRoot, () =>
        downloadFileOperation.execute(
          {
            bucket: SIMULATOR_BUCKET_NAME,
            path: REMOTE_PATH,
            localPath: "./downloads/./payload.txt",
          },
          extras,
        ),
      );

      assert.strictEqual(downloaded.localPath, path.join("downloads", "payload.txt"));
      assert.strictEqual(fs.readFileSync(expectedPath, "utf8"), CONTENT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("presignUrl returns an encoded object URL with an authorization query parameter", async () => {
    const { extras } = await createUploadedToolFixture(sim());

    const presigned = await presignUrlOperation.execute(
      { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
      extras,
    );

    const url = new URL(presigned.url);
    assert.strictEqual(presigned.expiresIn, 123);
    assert.strictEqual(url.pathname, `/file/${SIMULATOR_BUCKET_NAME}/folder/source%20file.txt`);
    const authorization = url.searchParams.get("Authorization");
    assert.ok(authorization);
    assert.strictEqual(presigned.message.includes(authorization), false);
    assert.match(presigned.message, /dedicated url field/i);
    assert.match(presigned.message, /file-name prefix/i);
    assert.match(presigned.message, /Objects created later with the same prefix/i);
  });

  test("presignUrl rejects bucket and folder prefix authorizations", async () => {
    const { extras } = await createUploadedToolFixture(sim());

    for (const unsafePath of ["", "folder/"]) {
      await assert.rejects(
        () =>
          presignUrlOperation.execute(
            { bucket: SIMULATOR_BUCKET_NAME, path: unsafePath, expiresIn: 123 },
            extras,
          ),
        /path must not be empty or a folder prefix/i,
      );
    }
  });

  test("presignUrl rejects control characters before list or authorization calls", async () => {
    let listRequested = false;
    let authorizationRequested = false;
    const bucket = {
      async listFileNames() {
        listRequested = true;
        return { files: [], nextFileName: null };
      },
      async getDownloadAuthorization() {
        authorizationRequested = true;
        return { authorizationToken: "control-token" };
      },
    };
    const client = {
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    await assert.rejects(
      () =>
        presignUrlOperation.execute(
          { bucket: SIMULATOR_BUCKET_NAME, path: "folder/bad\u009fname.txt", expiresIn: 123 },
          { getClient: () => client as never },
        ),
      /control characters/i,
    );
    assert.strictEqual(listRequested, false);
    assert.strictEqual(authorizationRequested, false);
  });

  test("presignUrl rejects an exact file that has same-prefix siblings", async () => {
    let authorizationRequested = false;
    const bucket = {
      async listFileNames(options: { prefix: string; pageSize: number }) {
        assert.deepStrictEqual(options, { prefix: REMOTE_PATH, pageSize: 2 });
        return {
          files: [{ fileName: REMOTE_PATH }, { fileName: `${REMOTE_PATH}.copy` }],
          nextFileName: null,
        };
      },
      async getDownloadAuthorization() {
        authorizationRequested = true;
        return { authorizationToken: "sibling-token" };
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    await assert.rejects(
      () =>
        presignUrlOperation.execute(
          { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
          { getClient: () => client as never },
        ),
      /additional current objects sharing this prefix/i,
    );
    assert.strictEqual(authorizationRequested, false);
  });

  test("presignUrl rejects hidden file markers", async () => {
    let authorizationRequested = false;
    const bucket = {
      async listFileNames(options: { prefix: string; pageSize: number }) {
        assert.deepStrictEqual(options, { prefix: REMOTE_PATH, pageSize: 2 });
        return {
          files: [{ fileName: REMOTE_PATH, action: "hide" }],
          nextFileName: null,
        };
      },
      async getDownloadAuthorization() {
        authorizationRequested = true;
        return { authorizationToken: "hidden-token" };
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    await assert.rejects(
      () =>
        presignUrlOperation.execute(
          { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
          { getClient: () => client as never },
        ),
      /path must exactly match one downloadable B2 file/i,
    );
    assert.strictEqual(authorizationRequested, false);
  });

  test("presignUrl accepts exact object entries with omitted action", async () => {
    const bucket = {
      async listFileNames(options: { prefix: string; pageSize: number }) {
        assert.deepStrictEqual(options, { prefix: REMOTE_PATH, pageSize: 2 });
        return {
          files: [{ fileName: REMOTE_PATH }],
          nextFileName: null,
        };
      },
      async getDownloadAuthorization(fileNamePrefix: string, validDurationInSeconds: number) {
        assert.strictEqual(fileNamePrefix, REMOTE_PATH);
        assert.strictEqual(validDurationInSeconds, 123);
        return { authorizationToken: "object-token" };
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    const presigned = await presignUrlOperation.execute(
      { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
      { getClient: () => client as never },
    );

    const url = new URL(presigned.url);
    assert.strictEqual(url.searchParams.get("Authorization"), "object-token");
  });

  test("presignUrl refuses share-only keys that cannot verify uniqueness", async () => {
    let authorizationRequested = false;
    const bucket = {
      async listFileNames() {
        throw Object.assign(new Error("missing listFiles capability"), {
          status: 401,
          code: "missing_capability",
        });
      },
      async getDownloadAuthorization() {
        authorizationRequested = true;
        return { authorizationToken: "share-only-token" };
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    await assert.rejects(
      () =>
        presignUrlOperation.execute(
          { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
          { getClient: () => client as never },
        ),
      /requires the listFiles capability/i,
    );
    assert.strictEqual(authorizationRequested, false);
  });

  test("presignUrl aborts on transient list authorization errors", async () => {
    let authorizationRequested = false;
    const bucket = {
      async listFileNames() {
        throw Object.assign(new Error("temporary forbidden"), {
          status: 403,
          code: "request_forbidden",
        });
      },
      async getDownloadAuthorization() {
        authorizationRequested = true;
        return { authorizationToken: "forbidden-token" };
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    await assert.rejects(
      () =>
        presignUrlOperation.execute(
          { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
          { getClient: () => client as never },
        ),
      /temporary forbidden/i,
    );
    assert.strictEqual(authorizationRequested, false);
  });

  test("presignUrl times out stalled list verification", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const timers: NodeJS.Timeout[] = [];
    let authorizationRequested = false;
    const bucket = {
      async listFileNames() {
        return new Promise<never>(() => undefined);
      },
      async getDownloadAuthorization() {
        authorizationRequested = true;
        return { authorizationToken: "stalled-token" };
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      _timeout?: number,
      ...args: unknown[]
    ) => {
      const timer = originalSetTimeout(callback, 0, ...args);
      timers.push(timer);
      return timer;
    }) as typeof setTimeout;

    try {
      await assert.rejects(
        () =>
          presignUrlOperation.execute(
            { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
            { getClient: () => client as never },
          ),
        /timed out/i,
      );
      assert.strictEqual(authorizationRequested, false);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      for (const timer of timers) {
        originalClearTimeout(timer);
      }
    }
  });

  test("presignUrl propagates token cancellation while waiting for B2", async () => {
    const tokenSource = new vscode.CancellationTokenSource();
    let authorizationRequested = false;
    let listStarted: (() => void) | undefined;
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    const bucket = {
      async listFileNames() {
        listStarted?.();
        return new Promise<never>(() => undefined);
      },
      async getDownloadAuthorization() {
        authorizationRequested = true;
        return { authorizationToken: "cancelled-token" };
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    try {
      const operation = presignUrlOperation.execute(
        { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
        { getClient: () => client as never },
        tokenSource.token,
      );
      await listStartedPromise;
      tokenSource.cancel();

      await assert.rejects(
        () => operation,
        (error) => {
          assert.ok(error instanceof vscode.CancellationError);
          return true;
        },
      );
      assert.strictEqual(authorizationRequested, false);
    } finally {
      tokenSource.dispose();
    }
  });

  test("presignUrl logs authorization that completes after cancellation", async () => {
    const tokenSource = new vscode.CancellationTokenSource();
    let resolveAuthorization:
      | ((
          value: { authorizationToken: string } | PromiseLike<{ authorizationToken: string }>,
        ) => void)
      | undefined;
    let authorizationStarted: (() => void) | undefined;
    const authorizationStartedPromise = new Promise<void>((resolve) => {
      authorizationStarted = resolve;
    });
    const authorizationPromise = new Promise<{ authorizationToken: string }>((resolve) => {
      resolveAuthorization = resolve;
    });
    const bucket = {
      async listFileNames(options: { prefix: string; pageSize: number }) {
        assert.deepStrictEqual(options, { prefix: REMOTE_PATH, pageSize: 2 });
        return { files: [{ fileName: REMOTE_PATH }], nextFileName: null };
      },
      async getDownloadAuthorization() {
        authorizationStarted?.();
        return authorizationPromise;
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };
    const errorLines: string[] = [];
    const restoreLogger = setPresignUrlLateAuthorizationLoggerForTest((message, error) => {
      errorLines.push(`${message} ${String(error)}`);
    });

    try {
      const operation = presignUrlOperation.execute(
        { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH, expiresIn: 123 },
        { getClient: () => client as never },
        tokenSource.token,
      );
      await authorizationStartedPromise;
      tokenSource.cancel();

      await assert.rejects(
        () => operation,
        (error) => {
          assert.ok(error instanceof vscode.CancellationError);
          return true;
        },
      );

      resolveAuthorization?.({ authorizationToken: "late-token" });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      const logged = errorLines.join("\n");
      assert.match(
        logged,
        /download authorization (?:completed|may complete) after timeout or cancellation/i,
      );
      assert.doesNotMatch(logged, /late-token/);
    } finally {
      restoreLogger();
      tokenSource.dispose();
    }
  });

  test("presignUrl late authorization logger redacts secret-looking text", async () => {
    const tokenSource = new vscode.CancellationTokenSource();
    const secretPath = `${REMOTE_PATH}?Authorization=secret-token`;
    let resolveAuthorization:
      | ((
          value: { authorizationToken: string } | PromiseLike<{ authorizationToken: string }>,
        ) => void)
      | undefined;
    let authorizationStarted: (() => void) | undefined;
    const authorizationStartedPromise = new Promise<void>((resolve) => {
      authorizationStarted = resolve;
    });
    const authorizationPromise = new Promise<{ authorizationToken: string }>((resolve) => {
      resolveAuthorization = resolve;
    });
    const bucket = {
      async listFileNames(options: { prefix: string; pageSize: number }) {
        assert.deepStrictEqual(options, { prefix: secretPath, pageSize: 2 });
        return { files: [{ fileName: secretPath }], nextFileName: null };
      },
      async getDownloadAuthorization() {
        authorizationStarted?.();
        return authorizationPromise;
      },
    };
    const client = {
      accountInfo: { getDownloadUrl: () => "https://download.example.com" },
      async getBucket(name: string) {
        return name === SIMULATOR_BUCKET_NAME ? bucket : null;
      },
    };

    const errorLines: string[] = [];
    const restoreLogger = setPresignUrlLateAuthorizationLoggerForTest((message, error) => {
      errorLines.push(`${message} ${String(error)}`);
    });

    try {
      const operation = presignUrlOperation.execute(
        { bucket: SIMULATOR_BUCKET_NAME, path: secretPath, expiresIn: 123 },
        { getClient: () => client as never },
        tokenSource.token,
      );
      await authorizationStartedPromise;
      tokenSource.cancel();

      await assert.rejects(
        () => operation,
        (error) => {
          assert.ok(error instanceof vscode.CancellationError);
          return true;
        },
      );

      resolveAuthorization?.({ authorizationToken: "late-token" });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      const logged = errorLines.join("\n");
      assert.match(logged, /<redacted>/);
      assert.doesNotMatch(logged, /secret-token|late-token/);
    } finally {
      restoreLogger();
      tokenSource.dispose();
    }
  });

  test("presignUrl rejects expirations beyond the B2 maximum", async () => {
    const { extras } = await createUploadedToolFixture(sim());

    await assert.rejects(
      () =>
        presignUrlOperation.execute(
          {
            bucket: SIMULATOR_BUCKET_NAME,
            path: REMOTE_PATH,
            expiresIn: MAX_PRESIGN_URL_EXPIRES_IN_SECONDS + 1,
          },
          extras,
        ),
      new RegExp(
        `expiresIn must be an integer between 1 and ${MAX_PRESIGN_URL_EXPIRES_IN_SECONDS} seconds`,
        "i",
      ),
    );
  });

  test("deleteFile removes the requested file version", async () => {
    const { bucket, extras } = await createUploadedToolFixture(sim());

    const deleted = await deleteFileOperation.execute(
      { bucket: SIMULATOR_BUCKET_NAME, path: REMOTE_PATH },
      extras,
    );

    assert.match(deleted.message, /Deleted folder\/source file\.txt/);
    assert.strictEqual(await bucket.getFileInfoByName(REMOTE_PATH), null);
  });
});
