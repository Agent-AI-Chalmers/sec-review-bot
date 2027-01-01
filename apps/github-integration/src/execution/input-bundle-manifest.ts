import fs from 'fs/promises'
import path from 'path'

import { WORKSPACE_SNAPSHOT_TAR_NAME } from '../artifacts/git-workspace.ts'
import { assertInputBundleManifest } from './execution-api-schema.ts'
import { EXECUTION_API_VERSION } from './execution-api-version.ts'

export const INPUT_BUNDLE_MANIFEST_NAME = 'manifest.json'

export async function writeInputBundleManifest({
  input_bundle_root
}: {
  input_bundle_root: string
}): Promise<void> {
  const manifest: Record<string, unknown> = {
    api_version: EXECUTION_API_VERSION,
    workspace: {
      snapshot: WORKSPACE_SNAPSHOT_TAR_NAME
    }
  }
  assertInputBundleManifest(manifest)
  await fs.writeFile(
    path.join(input_bundle_root, INPUT_BUNDLE_MANIFEST_NAME),
    JSON.stringify(manifest, null, 2),
    'utf8'
  )
}
