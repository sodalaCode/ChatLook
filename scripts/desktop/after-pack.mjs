// Läuft nach dem Zusammenstellen der App und vor dem Signieren bzw. Verpacken.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { rcodesign } from './rcodesign.mjs';

/** Echtes Zertifikat vorhanden? Dann signiert electron-builder anschließend selbst (nur auf macOS). */
const hasMacCertificate = () => Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

/** @param {import('electron-builder').AfterPackContext} context */
export default async function afterPack(context) {
  const { appOutDir, packager, electronPlatformName: platform } = context;

  // Das Programm soll sich nicht als allgemeine Node.js-Laufzeit missbrauchen lassen und nur das geprüfte app.asar laden.
  await packager.addElectronFuses(context, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: false,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: platform !== 'linux',
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });

  if (platform === 'linux') {
    const target = join(appOutDir, 'AppRun');
    copyFileSync(join(import.meta.dirname, 'AppRun'), target);
    chmodSync(target, 0o755);
    rmSync(join(appOutDir, 'chrome-sandbox'), { force: true }); // wirkt nur mit setuid root, das ein AppImage nicht haben kann
  }

  if (platform === 'darwin' && !(process.platform === 'darwin' && hasMacCertificate())) {
    // Ohne gültige (mindestens Ad-hoc-)Signatur startet auf Apple Silicon nichts.
    const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
    if (process.platform === 'darwin') execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
    else execFileSync(await rcodesign(), ['sign', app], { stdio: 'inherit' });
    console.log(`  • Ad-hoc-Signatur gesetzt: ${app}`);
  }
}
