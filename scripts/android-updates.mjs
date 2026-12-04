import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export function installAndroidUpdates(app, { state, signedAssets }) {
  const directory = join(state, 'updates')
  app.get('/api/mobilecodex/android-update', async c => {
    try {
      const { version, versionCode, sha256 } = JSON.parse(await readFile(join(directory, 'android.json'), 'utf8'))
      if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
          !Number.isSafeInteger(versionCode) || versionCode < 1 || !/^[a-f0-9]{64}$/.test(sha256)) return c.notFound()
      const apk = `MobileLink-${version}-${versionCode}-${sha256}.apk`
      const download = await signedAssets.createLocalDownload(
        join(directory, apk), directory, `MobileLink-${version}.apk`, 'application/vnd.android.package-archive',
      )
      return download ? c.json({ version, versionCode, relativeUrl: download.relativeUrl }) : c.notFound()
    } catch {
      return c.notFound()
    }
  })
}
