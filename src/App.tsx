import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { Download } from 'lucide-react';
import { DEFAULT_EXAM_CONFIG, DEFAULT_STUDENTS } from './data/defaultExam';
import type {
  AppView,
  ExamConfig,
  GoogleSheetConnection,
  StudentRecord,
  StudentScanResult,
} from './types';
import {
  initGoogleAuth,
  signInWithGoogleSheets,
  signOutGoogle,
} from './services/firebaseAuth';
import {
  createGoogleSpreadsheet,
  syncAllStudentsToGoogleSheet,
  upsertStudentToGoogleSheet,
} from './services/googleSheets';
import {
  downloadExcelWorkbook,
  generateExcelBuffer,
  pickLiveExcelFile,
  type LinkedExcelHandle,
} from './utils/excelSync';
import { StudentRosterSidebar } from './components/StudentRosterSidebar';
import { ScannerWorkspace } from './components/ScannerWorkspace';
import { StudentsManagerView } from './components/StudentsManagerView';
import { AnswerKeyEditorView } from './components/AnswerKeyEditorView';
import { SpreadsheetHubView } from './components/SpreadsheetHubView';

const STORAGE_EXAM_KEY = 'ljkscan_exam_config_v1';
const STORAGE_STUDENTS_KEY = 'ljkscan_students_v1';
const STORAGE_SHEET_META_KEY = 'ljkscan_sheet_meta_v1';

function loadInitialExam(): ExamConfig {
  try {
    const raw = localStorage.getItem(STORAGE_EXAM_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ExamConfig;
      if (parsed && Array.isArray(parsed.pgQuestions) && Array.isArray(parsed.essayQuestions)) {
        return parsed;
      }
    }
  } catch {
    // ignore corrupted storage
  }
  return DEFAULT_EXAM_CONFIG;
}

function loadInitialStudents(): StudentRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_STUDENTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StudentRecord[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // ignore corrupted storage
  }
  return DEFAULT_STUDENTS;
}

function loadInitialSheetMeta(): GoogleSheetConnection | null {
  try {
    const raw = localStorage.getItem(STORAGE_SHEET_META_KEY);
    if (raw) {
      return JSON.parse(raw) as GoogleSheetConnection;
    }
  } catch {
    // ignore
  }
  return null;
}

export default function App() {
  const [activeView, setActiveView] = useState<AppView>('scanner');
  const [examConfig, setExamConfig] = useState<ExamConfig>(loadInitialExam);
  const [students, setStudents] = useState<StudentRecord[]>(loadInitialStudents);
  const [selectedStudentId, setSelectedStudentId] = useState<string | null>(() => {
    const initial = loadInitialStudents();
    return initial[0]?.id ?? null;
  });

  // Google Sheets OAuth state (access token held strictly in memory)
  const [googleUser, setGoogleUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [sheetConnection, setSheetConnection] = useState<GoogleSheetConnection | null>(
    loadInitialSheetMeta,
  );
  const [linkedExcel, setLinkedExcel] = useState<LinkedExcelHandle | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);

  useEffect(() => {
    const unsub = initGoogleAuth(
      (user, token) => {
        setGoogleUser(user);
        setAccessToken(token);
      },
      () => {
        setAccessToken(null);
      },
    );
    return () => unsub();
  }, []);

  // Persist exam config
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_EXAM_KEY, JSON.stringify(examConfig));
    } catch {
      // ignore storage limit
    }
  }, [examConfig]);

  // Persist students (strip heavy image dataURLs if localStorage quota is tight)
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_STUDENTS_KEY, JSON.stringify(students));
    } catch {
      try {
        const lightweight = students.map((s) =>
          s.result
            ? {
                ...s,
                result: { ...s.result, imagePreviewDataUrl: undefined },
              }
            : s,
        );
        localStorage.setItem(STORAGE_STUDENTS_KEY, JSON.stringify(lightweight));
      } catch {
        // ignore if completely full
      }
    }
  }, [students]);

  // Persist Google Sheet metadata (never tokens)
  useEffect(() => {
    try {
      if (sheetConnection) {
        localStorage.setItem(STORAGE_SHEET_META_KEY, JSON.stringify(sheetConnection));
      } else {
        localStorage.removeItem(STORAGE_SHEET_META_KEY);
      }
    } catch {
      // ignore
    }
  }, [sheetConnection]);

  // Ensure selectedStudentId remains valid when students list changes
  useEffect(() => {
    if (students.length === 0) {
      setSelectedStudentId(null);
    } else if (!selectedStudentId || !students.some((s) => s.id === selectedStudentId)) {
      setSelectedStudentId(students[0].id);
    }
  }, [students, selectedStudentId]);

  const selectedStudent =
    students.find((s) => s.id === selectedStudentId) ?? null;

  const handleGoogleSignIn = async () => {
    setGlobalError(null);
    setIsLoggingIn(true);
    try {
      const { user, accessToken: token } = await signInWithGoogleSheets();
      setGoogleUser(user);
      setAccessToken(token);
    } catch (err: unknown) {
      setGlobalError(
        err instanceof Error ? err.message : 'Gagal masuk dengan akun Google.',
      );
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleGoogleSignOut = async () => {
    await signOutGoogle();
    setGoogleUser(null);
    setAccessToken(null);
  };

  const handleCreateSpreadsheet = async (title: string) => {
    if (!accessToken) {
      throw new Error('Silakan masuk dengan Google terlebih dahulu.');
    }
    const conn = await createGoogleSpreadsheet(accessToken, title, examConfig);
    setSheetConnection(conn);
    if (students.length > 0) {
      await syncAllStudentsToGoogleSheet(accessToken, conn, students, examConfig);
    }
  };

  const handleSyncAllToSheets = async () => {
    if (!accessToken || !sheetConnection) {
      throw new Error('Google Sheets belum terhubung.');
    }
    await syncAllStudentsToGoogleSheet(accessToken, sheetConnection, students, examConfig);
    const now = new Date().toISOString();
    setSheetConnection((prev) => (prev ? { ...prev, lastSyncedAt: now } : prev));
    setStudents((prev) => prev.map((s) => ({ ...s, syncedToSheetAt: now })));
  };

  const handleManualSyncStudentToSheet = async (student: StudentRecord) => {
    if (!accessToken || !sheetConnection) {
      throw new Error('Google Sheets belum terhubung.');
    }
    const idx = students.findIndex((s) => s.id === student.id);
    await upsertStudentToGoogleSheet(
      accessToken,
      sheetConnection,
      student,
      idx >= 0 ? idx : 0,
      examConfig,
    );
    const now = new Date().toISOString();
    setSheetConnection((prev) => (prev ? { ...prev, lastSyncedAt: now } : prev));
    setStudents((prev) =>
      prev.map((s) => (s.id === student.id ? { ...s, syncedToSheetAt: now } : s)),
    );
  };

  const handleSaveStudentResult = async (
    studentId: string,
    result: StudentScanResult,
  ) => {
    setGlobalError(null);
    let updatedTarget: StudentRecord | null = null;
    let updatedIndex = 0;

    const nextStudents = students.map((s, idx) => {
      if (s.id !== studentId) return s;
      updatedIndex = idx;
      updatedTarget = {
        ...s,
        status: 'graded',
        result,
      };
      return updatedTarget;
    });

    setStudents(nextStudents);

    // Real-time Excel file write if linked
    if (linkedExcel) {
      try {
        const buffer = await generateExcelBuffer(nextStudents, examConfig);
        await linkedExcel.write(buffer);
        const nowExcel = new Date().toISOString();
        setStudents((prev) =>
          prev.map((s) => (s.id === studentId ? { ...s, syncedToExcelAt: nowExcel } : s)),
        );
      } catch (err: unknown) {
        setGlobalError(
          err instanceof Error
            ? `Gagal memperbarui file Excel lokal: ${err.message}`
            : 'Gagal memperbarui file Excel lokal.',
        );
      }
    }

    // Real-time Google Sheets upsert if connected & auto-sync enabled
    if (updatedTarget && sheetConnection?.autoSync && accessToken) {
      try {
        await upsertStudentToGoogleSheet(
          accessToken,
          sheetConnection,
          updatedTarget,
          updatedIndex,
          examConfig,
        );
        const now = new Date().toISOString();
        setSheetConnection((prev) => (prev ? { ...prev, lastSyncedAt: now } : prev));
        setStudents((prev) =>
          prev.map((s) => (s.id === studentId ? { ...s, syncedToSheetAt: now } : s)),
        );
      } catch (err: unknown) {
        setGlobalError(
          err instanceof Error
            ? `Hasil scan tersimpan lokal, namun sinkronisasi Google Sheets gagal: ${err.message}`
            : 'Sinkronisasi Google Sheets gagal.',
        );
      }
    }
  };

  const handlePickLiveExcel = async () => {
    setGlobalError(null);
    try {
      const safeName = `nilai-${examConfig.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.xlsx`;
      const handle = await pickLiveExcelFile(safeName);
      const buffer = await generateExcelBuffer(students, examConfig);
      await handle.write(buffer);
      setLinkedExcel(handle);
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setGlobalError(
        'Browser membatasi penulisan file langsung di mode ini. Gunakan tombol Unduh File Excel (.xlsx) untuk menyimpan workbook.',
      );
    }
  };

  const handleDownloadExcel = async () => {
    setGlobalError(null);
    try {
      await downloadExcelWorkbook(students, examConfig);
    } catch (err: unknown) {
      setGlobalError(
        err instanceof Error ? err.message : 'Gagal membuat file Excel (.xlsx).',
      );
    }
  };

  const navItems: Array<{ id: AppView; label: string }> = [
    { id: 'scanner', label: 'Koreksi LJK' },
    { id: 'students', label: 'Data Siswa' },
    { id: 'keys', label: 'Kunci & Bobot' },
    { id: 'spreadsheet', label: 'Spreadsheet' },
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* 3-Zone Top Bar Contract */}
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-8 px-4 py-3.5 sm:px-6">
          {/* Zone 1: Single-element brand wordmark */}
          <a
            href="#scanner"
            onClick={(e) => {
              e.preventDefault();
              setActiveView('scanner');
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            LJKScan
          </a>

          {/* Zone 2: Concise single-line nav links */}
          <nav
            aria-label="Navigasi Utama"
            className="hidden md:flex items-center gap-7 text-sm font-medium"
          >
            {navItems.map((item) => {
              const isActive = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveView(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'border-teal-700 text-teal-800 font-semibold'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 primary action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={handleDownloadExcel}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              Unduh Excel
            </button>
          </div>
        </div>

        {/* Mobile navigation strip */}
        <nav
          aria-label="Navigasi Mobile"
          className="grid grid-cols-4 gap-1 border-t border-slate-100 px-2 py-1.5 md:hidden"
        >
          {navItems.map((item) => {
            const isActive = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveView(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`rounded-md px-1.5 py-1.5 text-center text-[11px] font-medium whitespace-nowrap truncate ${
                  isActive
                    ? 'bg-teal-50 text-teal-800 font-semibold'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
        {globalError && (
          <div
            role="alert"
            className="mb-5 flex items-center justify-between gap-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
          >
            <span>{globalError}</span>
            <button
              type="button"
              onClick={() => setGlobalError(null)}
              className="text-red-700 underline hover:text-red-900 whitespace-nowrap"
            >
              Tutup
            </button>
          </div>
        )}

        {activeView === 'scanner' && (
          <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
            <div className="lg:col-span-4 xl:col-span-3">
              <StudentRosterSidebar
                students={students}
                selectedStudentId={selectedStudentId}
                onSelectStudent={(id) => setSelectedStudentId(id)}
                onOpenCsvImport={() => setActiveView('students')}
              />
            </div>

            <div className="lg:col-span-8 xl:col-span-9">
              <ScannerWorkspace
                student={selectedStudent}
                examConfig={examConfig}
                sheetConnection={sheetConnection}
                hasGoogleToken={Boolean(accessToken)}
                onSaveStudentResult={handleSaveStudentResult}
                onManualSyncStudentToSheet={handleManualSyncStudentToSheet}
                onDownloadExcel={handleDownloadExcel}
                onGoToStudents={() => setActiveView('students')}
                onGoToSpreadsheet={() => setActiveView('spreadsheet')}
              />
            </div>
          </div>
        )}

        {activeView === 'students' && (
          <StudentsManagerView
            students={students}
            examConfig={examConfig}
            onUpdateStudents={setStudents}
            onJumpToScan={(studentId) => {
              setSelectedStudentId(studentId);
              setActiveView('scanner');
            }}
          />
        )}

        {activeView === 'keys' && (
          <AnswerKeyEditorView
            config={examConfig}
            onUpdateConfig={setExamConfig}
          />
        )}

        {activeView === 'spreadsheet' && (
          <SpreadsheetHubView
            students={students}
            examConfig={examConfig}
            googleUser={googleUser}
            accessToken={accessToken}
            isLoggingIn={isLoggingIn}
            sheetConnection={sheetConnection}
            linkedExcel={linkedExcel}
            onGoogleSignIn={handleGoogleSignIn}
            onGoogleSignOut={handleGoogleSignOut}
            onCreateSpreadsheet={handleCreateSpreadsheet}
            onConnectSpreadsheet={(conn) => setSheetConnection(conn)}
            onToggleAutoSync={(nextVal) =>
              setSheetConnection((prev) =>
                prev ? { ...prev, autoSync: nextVal } : prev,
              )
            }
            onSyncAllToSheets={handleSyncAllToSheets}
            onPickLiveExcel={handlePickLiveExcel}
            onDownloadExcel={handleDownloadExcel}
          />
        )}
      </main>
    </div>
  );
}
