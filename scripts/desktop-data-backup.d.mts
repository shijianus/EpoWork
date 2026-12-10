export interface DesktopBackupResult {
  path: string;
  manifestPath: string;
  format: "epocanvas-desktop-database-v1";
  sha256: string;
  bytes: number;
  createdAt: string;
  migrations: string[];
  scope: string;
}
export function backupDesktopData(
  dataDirectory: string,
  destination: string,
): Promise<DesktopBackupResult>;
export function restoreDesktopData(
  backupPath: string,
  destinationDirectory: string,
): {
  dataDirectory: string;
  database: string;
  sha256: string;
  scope: string;
  requiresProviderReauthorization: boolean;
};
