import { useState } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FileSpreadsheet,
  Link2,
  LogOut,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { ExamConfig, GoogleSheetConnection, StudentRecord } from '../types';
import {
  buildAllSpreadsheetRows,
  buildSpreadsheetHeaders,
} from '../utils/scoring';
import {
  extractSpreadsheetId,
  fetchSpreadsheetInfo,
} from '../services/googleSheets';
import { isFileSystemAccessSupported, type LinkedExcelHandle } from '../utils/excelSync';
import { ConfirmDialog } from './ConfirmDialog';

interface SpreadsheetHubViewProps {
  students: StudentRecord[];
  examConfig: ExamConfig;
  googleUser: User | null;
  accessToken: string | null;
  firestoreReady: boolean;
  firestoreReachable: boolean | null;
  isLoggingIn: boolean;
  sheetConnection: GoogleSheetConnection | null;
  linkedExcel: LinkedExcelHandle | null;
  onFirebaseSignIn: () => Promise<void>;
  onGoogleSignIn: () => Promise<void>;
  onGoogleSignOut: () => Promise<void>;
  onCreateSpreadsheet: (title: string) => Promise<void>;
  onConnectSpreadsheet: (conn: GoogleSheetConnection) => void;
  onToggleAutoSync: (nextVal: boolean) => void;
  onSyncAllToSheets: () => Promise<void>;
  onPickLiveExcel: () => Promise<void>;
  onDownloadExcel: () => Promise<void>;
}

export function SpreadsheetHubView({
  students,
  examConfig,
  googleUser,
  accessToken,
  firestoreReady,
  firestoreReachable,
  isLoggingIn,
  sheetConnection,
  linkedExcel,
  onFirebaseSignIn,
  onGoogleSignIn,
  onGoogleSignOut,
  onCreateSpreadsheet,
  onConnectSpreadsheet,
  onToggleAutoSync,
  onSyncAllToSheets,
  onPickLiveExcel,
  onDownloadExcel,
}: SpreadsheetHubViewProps) {
  const [newSheetTitle, setNewSheetTitle] = useState(
    `Rekap Nilai - ${examConfig.title}`,
  );
  const [sheetUrlInput, setSheetUrlInput] = useState('');
  const [fetchedInfo, setFetchedInfo] = useState<{
    spreadsheetId: string;
    spreadsheetTitle: string;
    spreadsheetUrl: string;
    availableSheets: string[];
    selectedTab: string;
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [confirmAction, setConfirmAction] = useState<
    | null
    | { type: 'create' }
    | { type: 'connect' }
    | { type: 'sync-all' }
    | { type: 'enable-autosync' }
  >(null);

  const headers = buildSpreadsheetHeaders(examConfig);
  const rows = buildAllSpreadsheetRows(students, examConfig);
  const fsSupported = isFileSystemAccessSupported();

  const handleInspectExistingSheet = async () => {
    setErrorMsg(null);
    setFeedbackMsg(null);
    if (!accessToken) {
      setErrorMsg('Silakan masuk dengan akun Google terlebih dahulu.');
      return;
    }
    const id = extractSpreadsheetId(sheetUrlInput);
    if (!id) {
      setErrorMsg('URL atau ID Google Sheets tidak valid.');
      return;
    }
    try {
      setBusy(true);
      const info = await fetchSpreadsheetInfo(accessToken, id);
      setFetchedInfo({
        ...info,
        selectedTab: info.availableSheets[0],
      });
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal memuat info spreadsheet.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmedAction = async () => {
    if (!confirmAction) return;
    setErrorMsg(null);
    setFeedbackMsg(null);
    try {
      setBusy(true);
      if (confirmAction.type === 'create') {
        await onCreateSpreadsheet(newSheetTitle.trim() || `Nilai ${examConfig.title}`);
        setFeedbackMsg('Spreadsheet Google Sheets baru berhasil dibuat dan terhubung.');
      } else if (confirmAction.type === 'connect' && fetchedInfo) {
        onConnectSpreadsheet({
          spreadsheetId: fetchedInfo.spreadsheetId,
          spreadsheetTitle: fetchedInfo.spreadsheetTitle,
          spreadsheetUrl: fetchedInfo.spreadsheetUrl,
          sheetTitle: fetchedInfo.selectedTab,
          availableSheets: fetchedInfo.availableSheets,
          autoSync: true,
        });
        setFetchedInfo(null);
        setSheetUrlInput('');
        setFeedbackMsg(`Terhubung ke "${fetchedInfo.spreadsheetTitle}" (tab ${fetchedInfo.selectedTab}).`);
      } else if (confirmAction.type === 'sync-all') {
        await onSyncAllToSheets();
        setFeedbackMsg(`Seluruh ${students.length} baris siswa berhasil direkam ke Google Sheets.`);
      } else if (confirmAction.type === 'enable-autosync') {
        onToggleAutoSync(true);
        setFeedbackMsg('Perekaman otomatis ke Google Sheets diaktifkan.');
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal memproses aksi Google Sheets.');
    } finally {
      setBusy(false);
      setConfirmAction(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Google Sheets Real-Time Card */}
        <section className="rounded-xl border border-slate-200 bg-white p-6 lg:col-span-7">
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 pb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Integrasi Google Sheets (Real-Time)
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Hubungkan akun Google Anda agar setiap hasil scan LJK langsung terekam ke Google Sheets.
              </p>
            </div>

            {googleUser ? (
              <div className="flex items-center gap-3">
                <div className="text-right">
                  <p className="text-xs font-medium text-slate-900">
                    {googleUser.displayName || googleUser.email}
                  </p>
                  <p
                    className={`text-xs ${
                      firestoreReady ? 'text-emerald-700' : 'text-amber-700'
                    }`}
                  >
                    {firestoreReady
                      ? `Cloud Firestore terhubung · ${googleUser.email}`
                      : `Menghubungkan Cloud Firestore... · ${googleUser.email}`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onGoogleSignOut}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  Keluar
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={isLoggingIn}
                onClick={onGoogleSignIn}
                className="gsi-material-button"
              >
                <div className="gsi-material-button-content-wrapper">
                  <div className="gsi-material-button-icon">
                    <svg
                      version="1.1"
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 48 48"
                      style={{ display: 'block' }}
                    >
                      <path
                        fill="#EA4335"
                        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                      />
                      <path
                        fill="#4285F4"
                        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                      />
                      <path
                        fill="#34A853"
                        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                      />
                    </svg>
                  </div>
                  <span>{isLoggingIn ? 'Menghubungkan...' : 'Sign in with Google'}</span>
                </div>
              </button>
            )}
          </div>

          {errorMsg && (
            <p role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-medium text-red-700">
              {errorMsg}
            </p>
          )}
          {feedbackMsg && (
            <p className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-800">
              {feedbackMsg}
            </p>
          )}

          {!accessToken ? (
            <div className="mt-5 rounded-lg bg-slate-50 p-5 text-left space-y-3">
              <div>
                <p className="text-sm font-medium text-slate-800">
                  {googleUser
                    ? firestoreReady
                      ? 'Firebase Aktif — Aktifkan Akses Google Sheets'
                      : 'Akun Google Masuk — Menghubungkan Firestore'
                    : 'Hubungkan Cloud Firebase & Google Sheets'}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">
                  {googleUser
                    ? 'Data ujian dan nilai siswa sudah tersinkron dengan Cloud Firestore. Klik tombol di bawah jika ingin mengaktifkan penulisan real-time ke Google Sheets.'
                    : firestoreReachable === false
                      ? 'Server Cloud Firestore tidak terjangkau saat ini. Periksa jaringan Anda lalu coba lagi.'
                      : 'Pilih "Hubungkan Firebase" untuk sinkronisasi cloud Firestore saja, atau "Sign in with Google" untuk menghubungkan Firebase sekaligus Google Sheets.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {!googleUser && (
                  <button
                    type="button"
                    disabled={isLoggingIn}
                    onClick={onFirebaseSignIn}
                    className="rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                  >
                    {isLoggingIn ? 'Menghubungkan...' : 'Hubungkan Firebase'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={isLoggingIn}
                  onClick={onGoogleSignIn}
                  className="gsi-material-button"
                >
                  <div className="gsi-material-button-content-wrapper">
                    <span>
                      {isLoggingIn
                        ? 'Menghubungkan...'
                        : googleUser
                          ? 'Aktifkan Akses Google Sheets'
                          : 'Hubungkan Google Sheets'}
                    </span>
                  </div>
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-5 space-y-5">
              {sheetConnection && (
                <div className="rounded-lg bg-emerald-50/70 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 text-emerald-700" />
                        <h3 className="text-sm font-semibold text-slate-900">
                          {sheetConnection.spreadsheetTitle}
                        </h3>
                      </div>
                      <p className="mt-1 text-xs text-slate-600">
                        Tab aktif: <span className="font-mono font-medium">{sheetConnection.sheetTitle}</span>
                        {sheetConnection.lastSyncedAt && (
                          <>
                            {' · '}Terakhir sinkron:{' '}
                            {new Date(sheetConnection.lastSyncedAt).toLocaleTimeString('id-ID')}
                          </>
                        )}
                      </p>
                    </div>

                    <a
                      href={sheetConnection.spreadsheetUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
                    >
                      Buka Google Sheets
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-emerald-200/70 pt-3">
                    <label className="flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={sheetConnection.autoSync}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setConfirmAction({ type: 'enable-autosync' });
                          } else {
                            onToggleAutoSync(false);
                          }
                        }}
                        className="h-4 w-4 rounded border-slate-300 text-teal-700 focus:ring-teal-600"
                      />
                      Rekam otomatis ke Google Sheets setiap selesai scan LJK
                    </label>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmAction({ type: 'sync-all' })}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50 whitespace-nowrap"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Sinkronkan Semua Siswa ({students.length})
                    </button>
                  </div>
                </div>
              )}

              {/* Create new Google Sheet */}
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="rounded-lg bg-slate-50 p-4">
                  <h3 className="text-xs font-semibold text-slate-900">
                    Buat Google Sheet Baru
                  </h3>
                  <label htmlFor="new-sheet-title" className="sr-only">
                    Judul Google Sheet Baru
                  </label>
                  <input
                    id="new-sheet-title"
                    type="text"
                    value={newSheetTitle}
                    onChange={(e) => setNewSheetTitle(e.target.value)}
                    placeholder="Judul spreadsheet..."
                    className="mt-2 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmAction({ type: 'create' })}
                    className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Buat &amp; Hubungkan Sheet Baru
                  </button>
                </div>

                {/* Connect Existing Google Sheet */}
                <div className="rounded-lg bg-slate-50 p-4">
                  <h3 className="text-xs font-semibold text-slate-900">
                    Hubungkan Google Sheet yang Ada
                  </h3>
                  <label htmlFor="existing-sheet-url" className="sr-only">
                    URL atau ID Google Sheets
                  </label>
                  <input
                    id="existing-sheet-url"
                    type="text"
                    value={sheetUrlInput}
                    onChange={(e) => setSheetUrlInput(e.target.value)}
                    placeholder="Tempel URL atau ID Google Sheets..."
                    className="mt-2 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy || !sheetUrlInput.trim()}
                    onClick={handleInspectExistingSheet}
                    className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    Periksa &amp; Pilih Tab Sheet
                  </button>
                </div>
              </div>

              {fetchedInfo && (
                <div className="rounded-lg bg-teal-50/70 p-4">
                  <p className="text-xs font-semibold text-slate-900">
                    Ditemukan: {fetchedInfo.spreadsheetTitle}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <label htmlFor="sheet-tab-select" className="text-xs text-slate-700">
                      Pilih Tab Sheet:
                    </label>
                    <select
                      id="sheet-tab-select"
                      value={fetchedInfo.selectedTab}
                      onChange={(e) =>
                        setFetchedInfo({ ...fetchedInfo, selectedTab: e.target.value })
                      }
                      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
                    >
                      {fetchedInfo.availableSheets.map((tab) => (
                        <option key={tab} value={tab}>
                          {tab}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => setConfirmAction({ type: 'connect' })}
                      className="rounded-lg bg-teal-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
                    >
                      Hubungkan Tab Ini
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Live Excel (.xlsx) Integration Card */}
        <section className="rounded-xl border border-slate-200 bg-white p-6 lg:col-span-5">
          <h2 className="text-base font-semibold text-slate-900">
            Integrasi File Excel (.xlsx)
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Hubungkan file Excel lokal untuk pembaruan otomatis setiap scan, atau unduh workbook Excel lengkap dengan rumus rata-rata kelas.
          </p>

          <div className="mt-5 space-y-3">
            <button
              type="button"
              onClick={onDownloadExcel}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-teal-800 whitespace-nowrap"
            >
              <Download className="h-4 w-4" />
              Unduh File Excel (.xlsx)
            </button>

            {fsSupported && (
              <button
                type="button"
                onClick={onPickLiveExcel}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 whitespace-nowrap"
              >
                <FileSpreadsheet className="h-4 w-4" />
                {linkedExcel
                  ? `Terhubung: ${linkedExcel.name}`
                  : 'Hubungkan Excel Lokal (.xlsx)'}
              </button>
            )}

            {linkedExcel && (
              <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-800">
                Setiap siswa yang selesai dipindai akan otomatis memperbarui file{' '}
                <span className="font-mono font-semibold">{linkedExcel.name}</span>.
              </p>
            )}

            <div className="border-t border-slate-200 pt-3 text-xs text-slate-500 space-y-1">
              <p>Workbook berisi 3 sheet otomatis:</p>
              <p>1. Rekap Nilai (Skor PG, Essay, Total, Nilai 0-100 &amp; rumus rata-rata)</p>
              <p>2. Detail Essay (Transkripsi OCR &amp; catatan evaluasi)</p>
              <p>3. Kunci &amp; Bobot (Referensi konfigurasi ujian)</p>
            </div>
          </div>
        </section>
      </div>

      {/* Live Spreadsheet Table Preview */}
      <section className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Pratinjau Langsung Data Spreadsheet
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Struktur kolom dan nilai di bawah ini identik dengan baris yang dikirim ke Google Sheets dan file Excel (.xlsx).
            </p>
          </div>
          <span className="font-mono text-xs text-slate-500 tabular-nums">
            {rows.length} baris · {headers.length} kolom
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <tr>
                {headers.map((h) => (
                  <th key={h} className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={headers.length}
                    className="px-6 py-8 text-center text-slate-500"
                  >
                    Belum ada baris data siswa.
                  </td>
                </tr>
              ) : (
                rows.map((row, rIdx) => (
                  <tr key={rIdx} className="hover:bg-slate-50/70">
                    {row.map((cell, cIdx) => (
                      <td
                        key={cIdx}
                        className={`whitespace-nowrap px-3.5 py-2 ${
                          typeof cell === 'number'
                            ? 'font-mono tabular-nums text-slate-900'
                            : 'text-slate-700'
                        }`}
                      >
                        {String(cell)}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <ConfirmDialog
        open={confirmAction !== null}
        title={
          confirmAction?.type === 'create'
            ? 'Buat Google Sheet Baru?'
            : confirmAction?.type === 'connect'
              ? 'Hubungkan ke Google Sheet ini?'
              : confirmAction?.type === 'enable-autosync'
                ? 'Aktifkan Sinkronisasi Otomatis?'
                : 'Perbarui Seluruh Data Google Sheets?'
        }
        description={
          confirmAction?.type === 'create'
            ? `Aplikasi akan membuat spreadsheet baru berjudul "${newSheetTitle}" di akun Google Anda dan mengisi baris header ujian.`
            : confirmAction?.type === 'connect' && fetchedInfo
              ? `Aplikasi akan menghubungkan tab "${fetchedInfo.selectedTab}" di "${fetchedInfo.spreadsheetTitle}" untuk merekam nilai siswa.`
              : confirmAction?.type === 'enable-autosync' && sheetConnection
                ? `Setiap hasil scan LJK akan otomatis menulis atau memperbarui baris siswa pada tab "${sheetConnection.sheetTitle}" di "${sheetConnection.spreadsheetTitle}".`
                : `Tindakan ini akan menimpa isi tab "${sheetConnection?.sheetTitle}" pada "${sheetConnection?.spreadsheetTitle}" dengan ${students.length} data siswa terbaru.`
        }
        details={
          confirmAction?.type === 'sync-all' && sheetConnection
            ? [
                `Spreadsheet: ${sheetConnection.spreadsheetTitle}`,
                `Tab target: ${sheetConnection.sheetTitle}`,
                `Jumlah baris: ${students.length} siswa + 1 header`,
              ]
            : undefined
        }
        confirmLabel="Lanjutkan & Simpan"
        loading={busy}
        onConfirm={handleConfirmedAction}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
}
