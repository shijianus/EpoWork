type BackupReply = Awaited<ReturnType<Window["epocanvas"]["settings"]["backupData"]>>;
type RestoreReply = Awaited<ReturnType<Window["epocanvas"]["settings"]["restoreData"]>>;

export type VerifiedBackup = {
  path: string;
  manifestPath: string;
  sha256: string;
  bytes: number;
  scope: string;
};

export type VerifiedRestore = {
  dataDirectory: string;
  database: string;
  sha256: string;
  scope: string;
};

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function checksum(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

export function verifiedBackupResult(result: BackupReply): VerifiedBackup | null {
  if (result.canceled === true) return null;
  if (
    result.canceled !== false ||
    !nonempty(result.path) ||
    !nonempty(result.manifestPath) ||
    !checksum(result.sha256) ||
    typeof result.bytes !== "number" ||
    !Number.isSafeInteger(result.bytes) ||
    result.bytes <= 0 ||
    !nonempty(result.scope)
  )
    throw new Error(
      "The backup did not return a complete verification result. Treat it as unverified.",
    );
  return {
    path: result.path,
    manifestPath: result.manifestPath,
    sha256: result.sha256,
    bytes: result.bytes,
    scope: result.scope,
  };
}

export function verifiedRestoreResult(result: RestoreReply): VerifiedRestore | null {
  if (result.canceled === true) return null;
  if (
    result.canceled !== false ||
    !nonempty(result.dataDirectory) ||
    !nonempty(result.database) ||
    !checksum(result.sha256) ||
    !nonempty(result.scope) ||
    result.requiresProviderReauthorization !== true
  )
    throw new Error(
      "The restore did not return a complete verification result. Do not open it as verified data.",
    );
  return {
    dataDirectory: result.dataDirectory,
    database: result.database,
    sha256: result.sha256,
    scope: result.scope,
  };
}

function windowsPath(value: string): boolean {
  // Drive-qualified and UNC paths only; do not turn commands or relative paths into launch scripts.
  return (
    Array.from(value).every((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    }) &&
    !/[<>"|?*]/.test(value) &&
    (/^[a-z]:[\\/][^:]+$/i.test(value) || /^\\\\[^\\/:]+[\\/][^\\/:]+[\\/][^:]+$/.test(value))
  );
}

function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function restoreLaunchCommand(
  dataDirectory: string,
  executableInput: string,
): { command: string; error?: never } | { command?: never; error: string } {
  let executable = executableInput.trim();
  if (executable.startsWith('"') && executable.endsWith('"')) executable = executable.slice(1, -1);
  if (!windowsPath(dataDirectory))
    return { error: "The restored data directory must be an absolute Windows path." };
  if (!windowsPath(executable) || !/\.exe$/i.test(executable))
    return {
      error:
        "Paste the full path to the installed application .exe, without shortcut arguments. A pair of surrounding double quotes is allowed.",
    };
  return {
    command: [
      "$epocanvasPreviousData = [Environment]::GetEnvironmentVariable('EPOCANVAS_USER_DATA', 'Process')",
      "try {",
      `  $env:EPOCANVAS_USER_DATA = ${powershellLiteral(dataDirectory)}`,
      "  $epocanvasDatabase = [IO.FileInfo]::new([IO.Path]::Combine($env:EPOCANVAS_USER_DATA, 'epocanvas.sqlite'))",
      "  if (-not $epocanvasDatabase.Exists -or $epocanvasDatabase.Length -eq 0) {",
      "    throw 'Restored database missing or empty. Check the restored folder or restore another verified backup.'",
      "  }",
      `  Start-Process -FilePath ${powershellLiteral(executable)} -Wait -ErrorAction Stop`,
      "} finally {",
      "  if ($null -eq $epocanvasPreviousData) {",
      "    Remove-Item Env:EPOCANVAS_USER_DATA -ErrorAction SilentlyContinue",
      "  } else {",
      "    $env:EPOCANVAS_USER_DATA = $epocanvasPreviousData",
      "  }",
      "}",
    ].join("\n"),
  };
}
