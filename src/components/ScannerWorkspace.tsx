import { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Download,
  FileSpreadsheet,
  FileText,
  LayoutTemplate,
  Loader2,
  Printer,
  RefreshCw,
  ScanLine,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type {
  ExamConfig,
  GoogleSheetConnection,
  PGOption,
  StudentRecord,
  StudentScanResult,
} from '../types';
import {
  clampEssayScore,
  computeMaxScore,
  recalculateStudentResult,
  roundScore,
} from '../utils/scoring';
import { generateLjkSheetImage } from '../utils/ljkSampleGenerator';
import type { LjkTemplateSettings } from '../utils/ljkTemplateConfig';
import { ConfirmDialog } from './ConfirmDialog';
import { LjkFormatModal } from './LjkFormatModal';

interface ScannerWorkspaceProps {
  student: StudentRecord | null;
  examConfig: ExamConfig;
  templateSettings: LjkTemplateSettings;
  onUpdateTemplateSettings: (next: LjkTemplateSettings) => void;
  sheetConnection: GoogleSheetConnection | null;
  hasGoogleToken: boolean;
  onSaveStudentResult: (studentId: string, result: StudentScanResult) => Promise<void>;
  onManualSyncStudentToSheet: (student: StudentRecord) => Promise<void>;
  onDownloadExcel: () => Promise<void>;
  onGoToStudents: () => void;
  onGoToSpreadsheet: () => void;
}

const ALL_OPTIONS: PGOption[] = ['A', 'B', 'C', 'D', 'E'];

export function ScannerWorkspace({
  student,
  examConfig,
  templateSettings,
  onUpdateTemplateSettings,
  sheetConnection,
  hasGoogleToken,
  onSaveStudentResult,
  onManualSyncStudentToSheet,
  onDownloadExcel,
  onGoToStudents,
  onGoToSpreadsheet,
}: ScannerWorkspaceProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [stagedImageUrl, setStagedImageUrl] = useState<string | null>(null);
  const [stagedMimeType, setStagedMimeType] = useState<string>('image/png');
  const [stagedFileName, setStagedFileName] = useState<string>('');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [confirmSheetWriteOpen, setConfirmSheetWriteOpen] = useState(false);
  const [isSyncingSheet, setIsSyncingSheet] = useState(false);
  const [formatModalOpen, setFormatModalOpen] = useState(false);

  const { pgMax, essayMax, totalMax } = computeMaxScore(examConfig);
  const visibleOptions = ALL_OPTIONS.slice(0, examConfig.pgOptionsCount);

  // Sync staged image when switching selected student
  useEffect(() => {
    setScanError(null);
    setSyncNotice(null);
    setCameraError(null);
    if (student?.result?.imagePreviewDataUrl) {
      setStagedImageUrl(student.result.imagePreviewDataUrl);
      setStagedMimeType('image/png');
    } else {
      setStagedImageUrl(null);
    }
  }, [student?.id]);

  // Stop camera stream on unmount
  useEffect(() => {
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  };

  const startCamera = async () => {
    setCameraError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1600 } },
      });
      streamRef.current = stream;
      setCameraActive(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      });
    } catch {
      setCameraError(
        'Kamera tidak tersedia atau izin kamera ditolak. Anda dapat mengunggah foto LJK sebagai gantinya.',
      );
    }
  };

  const captureFromCamera = () => {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 960;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    setStagedImageUrl(dataUrl);
    setStagedMimeType('image/jpeg');
    stopCamera();
  };

  const handleFileUpload = (file: File | undefined) => {
    if (!file) return;
    setScanError(null);
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
    const mime = allowed.has(file.type)
      ? file.type
      : file.name.toLowerCase().endsWith('.pdf')
        ? 'application/pdf'
        : 'image/jpeg';
    setStagedFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      const rawDataUrl = reader.result;
      if (mime === 'application/pdf') {
        setStagedImageUrl(rawDataUrl);
        setStagedMimeType(mime);
        return;
      }

      // Normalize oversized raster uploads (e.g., 12MP phone photos) to max 1800px JPEG for rapid OCR
      const img = new Image();
      img.onload = () => {
        const maxEdge = 1800;
        const scale = Math.min(1, maxEdge / Math.max(img.width || 1, img.height || 1));
        if (scale < 1 || rawDataUrl.length > 700_000) {
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            setStagedImageUrl(canvas.toDataURL('image/jpeg', 0.9));
            setStagedMimeType('image/jpeg');
            return;
          }
        }
        setStagedImageUrl(rawDataUrl);
        setStagedMimeType(mime);
      };
      img.onerror = () => {
        setStagedImageUrl(rawDataUrl);
        setStagedMimeType(mime);
      };
      img.src = rawDataUrl;
    };
    reader.readAsDataURL(file);
  };

  const handleGenerateDemoSheet = () => {
    if (!student) return;
    setScanError(null);
    const dataUrl = generateLjkSheetImage(
      examConfig,
      student,
      'filled-demo',
      templateSettings,
      'image/jpeg',
    );
    setStagedImageUrl(dataUrl);
    setStagedMimeType('image/jpeg');
    setStagedFileName('');
  };

  const handleDownloadBlankTemplate = () => {
    const dataUrl = generateLjkSheetImage(examConfig, null, 'blank-template', templateSettings);
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `template-ljk-${examConfig.subject.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleRunOcrScan = async () => {
    if (!student || !stagedImageUrl) return;
    setScanError(null);
    setSyncNotice(null);
    setIsScanning(true);

    try {
      const response = await fetch('/api/ocr/grade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: stagedImageUrl,
          mimeType: stagedMimeType,
          pgOptionsCount: examConfig.pgOptionsCount,
          studentName: student.name,
          studentNis: student.nis,
          pgQuestions: examConfig.pgQuestions,
          essayQuestions: examConfig.essayQuestions,
        }),
      });

      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload?.error || `OCR gagal (HTTP ${response.status})`);
      }

      const fullResult: StudentScanResult = {
        scannedAt: payload.scannedAt || new Date().toISOString(),
        detectedSheetName: payload.detectedSheetName || '',
        detectedSheetNis: payload.detectedSheetNis || '',
        imagePreviewDataUrl: stagedMimeType === 'application/pdf' ? undefined : stagedImageUrl,
        pgResults: payload.pgResults || [],
        essayResults: payload.essayResults || [],
        pgScore: Number(payload.pgScore) || 0,
        essayScore: Number(payload.essayScore) || 0,
        totalScore: Number(payload.totalScore) || 0,
        maxTotalScore: Number(payload.maxTotalScore) || totalMax,
      };

      await onSaveStudentResult(student.id, fullResult);
      setSyncNotice(
        sheetConnection?.autoSync && hasGoogleToken
          ? `Hasil koreksi ${student.name} selesai dan langsung terekam ke Google Sheets.`
          : `Hasil koreksi ${student.name} tersimpan.`,
      );
    } catch (err: unknown) {
      setScanError(
        err instanceof Error ? err.message : 'Terjadi kesalahan saat memproses OCR LJK.',
      );
    } finally {
      setIsScanning(false);
    }
  };

  const handleOverridePG = async (questionNumber: number, newChoice: string) => {
    if (!student?.result) return;
    const updatedPG = student.result.pgResults.map((item) => {
      if (item.number !== questionNumber) return item;
      const detected = item.detectedAnswer === newChoice ? '' : newChoice;
      const isCorrect = detected !== '' && detected === item.correctAnswer;
      return {
        ...item,
        detectedAnswer: detected,
        isCorrect,
        score: isCorrect ? roundScore(item.maxWeight) : 0,
        confidence: 'high' as const,
      };
    });

    const nextResult = recalculateStudentResult(
      updatedPG,
      student.result.essayResults,
      student.result.scannedAt,
      {
        imagePreviewDataUrl: student.result.imagePreviewDataUrl,
        detectedSheetName: student.result.detectedSheetName,
        detectedSheetNis: student.result.detectedSheetNis,
      },
    );
    await onSaveStudentResult(student.id, nextResult);
  };

  const handleOverrideEssayScore = async (questionNumber: number, rawVal: number) => {
    if (!student?.result) return;
    const updatedEssay = student.result.essayResults.map((item) => {
      if (item.number !== questionNumber) return item;
      return {
        ...item,
        score: clampEssayScore(rawVal, item.maxWeight),
      };
    });

    const nextResult = recalculateStudentResult(
      student.result.pgResults,
      updatedEssay,
      student.result.scannedAt,
      {
        imagePreviewDataUrl: student.result.imagePreviewDataUrl,
        detectedSheetName: student.result.detectedSheetName,
        detectedSheetNis: student.result.detectedSheetNis,
      },
    );
    await onSaveStudentResult(student.id, nextResult);
  };

  const handleOverrideEssayText = async (questionNumber: number, text: string) => {
    if (!student?.result) return;
    const updatedEssay = student.result.essayResults.map((item) =>
      item.number === questionNumber ? { ...item, transcribedText: text } : item,
    );
    const nextResult = recalculateStudentResult(
      student.result.pgResults,
      updatedEssay,
      student.result.scannedAt,
      {
        imagePreviewDataUrl: student.result.imagePreviewDataUrl,
        detectedSheetName: student.result.detectedSheetName,
        detectedSheetNis: student.result.detectedSheetNis,
      },
    );
    await onSaveStudentResult(student.id, nextResult);
  };

  const handleConfirmManualSheetWrite = async () => {
    if (!student) return;
    try {
      setIsSyncingSheet(true);
      await onManualSyncStudentToSheet(student);
      setSyncNotice(`Nilai ${student.name} berhasil direkam ke Google Sheets.`);
    } catch (err: unknown) {
      setScanError(
        err instanceof Error ? err.message : 'Gagal menulis baris ke Google Sheets.',
      );
    } finally {
      setIsSyncingSheet(false);
      setConfirmSheetWriteOpen(false);
    }
  };

  if (!student) {
    return (
      <section className="flex min-h-[460px] flex-col items-center justify-center rounded-xl border border-slate-200 bg-white p-8 text-center">
        <ScanLine className="h-10 w-10 text-slate-300" />
        <h2 className="mt-3 text-base font-semibold text-slate-900">
          Pilih Siswa untuk Memulai Scan LJK
        </h2>
        <p className="mt-1 max-w-md text-sm text-slate-500">
          Klik nama siswa pada daftar di sebelah kiri, atau impor data siswa secara massal dari file CSV terlebih dahulu.
        </p>
        <button
          type="button"
          onClick={onGoToStudents}
          className="mt-5 inline-flex items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white hover:bg-teal-800"
        >
          Kelola &amp; Impor Data Siswa
        </button>
      </section>
    );
  }

  const res = student.result;
  const normalized100 =
    res && res.maxTotalScore > 0
      ? roundScore((res.totalScore / res.maxTotalScore) * 100)
      : 0;
  const isPassed = res ? normalized100 >= examConfig.passingGrade : false;

  return (
    <div className="space-y-6">
      {/* Active Student Header */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-medium text-teal-700">
              {examConfig.subject} · {examConfig.title}
            </p>
            <h1 className="mt-1 text-xl font-bold tracking-tight text-slate-900">
              {student.name}
            </h1>
            <p className="mt-1 font-mono text-xs text-slate-500 tabular-nums">
              NIS {student.nis} · Kelas {student.className}
              {student.syncedToSheetAt && (
                <> · Terekam Sheets {new Date(student.syncedToSheetAt).toLocaleTimeString('id-ID')}</>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {sheetConnection && hasGoogleToken ? (
              <button
                type="button"
                disabled={!res || isSyncingSheet}
                onClick={() => setConfirmSheetWriteOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Rekam ke Google Sheets
              </button>
            ) : (
              <button
                type="button"
                onClick={onGoToSpreadsheet}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                Hubungkan Google Sheets
              </button>
            )}

            <button
              type="button"
              onClick={onDownloadExcel}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              Ekspor Excel (.xlsx)
            </button>
          </div>
        </div>

        {/* Upload & Scan Controls */}
        <div className="mt-5 border-t border-slate-200 pt-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                className="hidden"
                onChange={(e) => handleFileUpload(e.target.files?.[0])}
              />
              <button
                type="button"
                aria-label="Unggah Foto atau PDF LJK"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap"
              >
                <Upload className="h-3.5 w-3.5" />
                Unggah LJK
              </button>

              {!cameraActive ? (
                <button
                  type="button"
                  aria-label="Buka Kamera Langsung"
                  onClick={startCamera}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap"
                >
                  <Camera className="h-3.5 w-3.5" />
                  Kamera
                </button>
              ) : (
                <button
                  type="button"
                  onClick={stopCamera}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 whitespace-nowrap"
                >
                  <X className="h-3.5 w-3.5" />
                  Tutup Kamera
                </button>
              )}

              <button
                type="button"
                onClick={handleGenerateDemoSheet}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
              >
                <Sparkles className="h-3.5 w-3.5 text-teal-700" />
                Sampel LJK
              </button>

              <button
                type="button"
                onClick={() => setFormatModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
              >
                <LayoutTemplate className="h-3.5 w-3.5 text-teal-700" />
                Format LJK
              </button>

              <button
                type="button"
                onClick={handleDownloadBlankTemplate}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap"
              >
                <Printer className="h-3.5 w-3.5" />
                Unduh Kosong
              </button>
            </div>

            <button
              type="button"
              disabled={!stagedImageUrl || isScanning}
              onClick={handleRunOcrScan}
              className="inline-flex items-center gap-2 rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap"
            >
              {isScanning ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Memindai OCR...
                </>
              ) : (
                <>
                  <ScanLine className="h-4 w-4" />
                  {res ? 'Scan Ulang OCR' : 'Scan & Koreksi OCR'}
                </>
              )}
            </button>
          </div>

          {cameraError && (
            <p role="alert" className="mt-3 text-xs font-medium text-red-600">
              {cameraError}
            </p>
          )}
          {scanError && (
            <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-medium text-red-700">
              {scanError}
            </p>
          )}
          {syncNotice && (
            <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-800">
              {syncNotice}
            </p>
          )}
        </div>

        {/* Camera Feed */}
        {cameraActive && (
          <div className="mt-5 overflow-hidden rounded-xl border border-slate-200 bg-slate-950 p-3">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="mx-auto max-h-[380px] w-full rounded-lg object-contain"
            />
            <div className="mt-3 flex justify-center">
              <button
                type="button"
                onClick={captureFromCamera}
                className="inline-flex items-center gap-2 rounded-lg bg-teal-600 px-5 py-2 text-sm font-semibold text-white hover:bg-teal-500"
              >
                <Camera className="h-4 w-4" />
                Ambil Foto Lembar Jawaban
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Score Summary Strip (Flat 4-Column Hairline Grid) */}
      {res && (
        <section
          aria-label="Ringkasan Nilai Siswa"
          className="grid grid-cols-2 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white sm:grid-cols-4 sm:divide-x sm:divide-y-0"
        >
          <div className="p-5">
            <p className="text-xs text-slate-500">Skor Pilihan Ganda</p>
            <p className="mt-1 font-mono text-2xl font-bold text-slate-900 tabular-nums">
              {res.pgScore}
              <span className="text-sm font-normal text-slate-400"> / {pgMax}</span>
            </p>
          </div>
          <div className="p-5">
            <p className="text-xs text-slate-500">Skor Essay</p>
            <p className="mt-1 font-mono text-2xl font-bold text-slate-900 tabular-nums">
              {res.essayScore}
              <span className="text-sm font-normal text-slate-400"> / {essayMax}</span>
            </p>
          </div>
          <div className="p-5">
            <p className="text-xs text-slate-500">Total Skor</p>
            <p className="mt-1 font-mono text-2xl font-bold text-teal-700 tabular-nums">
              {res.totalScore}
              <span className="text-sm font-normal text-slate-400"> / {res.maxTotalScore}</span>
            </p>
          </div>
          <div className="p-5">
            <p className="text-xs text-slate-500">Nilai Akhir (KKM {examConfig.passingGrade})</p>
            <div className="mt-1 flex items-baseline gap-2.5">
              <span className="font-mono text-2xl font-bold text-slate-900 tabular-nums">
                {normalized100}
              </span>
              <span
                className={`text-xs font-semibold ${
                  isPassed ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {isPassed ? 'Tuntas' : 'Remedial'}
              </span>
            </div>
          </div>
        </section>
      )}

      {/* Split Preview + Detailed Grading */}
      <div className="grid gap-6 xl:grid-cols-12">
        {/* Left: Scanned Sheet Preview */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 xl:col-span-5">
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-3">
            <h2 className="text-sm font-semibold text-slate-900">
              Pratinjau Lembar Jawaban
            </h2>
            {res?.detectedSheetName && (
              <span className="text-xs text-slate-500 truncate max-w-[200px]">
                OCR Nama: {res.detectedSheetName}
              </span>
            )}
          </div>

          {stagedImageUrl ? (
            stagedMimeType === 'application/pdf' ? (
              <div className="mt-4 flex min-h-[320px] flex-col items-center justify-center rounded-lg border border-slate-200 bg-slate-50 p-6 text-center">
                <FileText className="h-10 w-10 text-teal-700" />
                <p className="mt-3 text-sm font-semibold text-slate-900">
                  {stagedFileName || 'Lembar Jawaban (PDF)'}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Berkas PDF LJK siap dipindai langsung menggunakan Gemini OCR.
                </p>
              </div>
            ) : (
              <div className="mt-4 overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
                <img
                  src={stagedImageUrl}
                  alt={`Lembar jawaban ${student.name}`}
                  referrerPolicy="no-referrer"
                  className="max-h-[580px] w-full object-contain"
                />
              </div>
            )
          ) : (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                handleFileUpload(e.dataTransfer.files?.[0]);
              }}
              className="mt-4 flex min-h-[360px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-slate-50 p-6 text-center"
            >
              <Upload className="h-8 w-8 text-slate-400" />
              <p className="mt-3 text-sm font-medium text-slate-800">
                Seret foto/PDF LJK ke sini, ambil lewat kamera, atau buat sampel LJK
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Mendukung format JPG, PNG, WebP, dan PDF untuk koreksi PG serta tulisan tangan Essay.
              </p>
              <button
                type="button"
                onClick={handleGenerateDemoSheet}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                <Sparkles className="h-3.5 w-3.5 text-teal-700" />
                Muat Sampel LJK Siap Uji
              </button>
            </div>
          )}
        </section>

        {/* Right: PG + Essay Detailed Breakdown */}
        <section className="space-y-6 xl:col-span-7">
          {/* PG Breakdown */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Hasil Pilihan Ganda ({examConfig.pgQuestions.length} Soal)
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Klik huruf A–{visibleOptions[visibleOptions.length - 1]} jika ingin mengoreksi pembacaan OCR secara manual.
                </p>
              </div>
              {res && (
                <span className="font-mono text-xs font-semibold text-slate-700 tabular-nums">
                  {res.pgResults.filter((r) => r.isCorrect).length}/{res.pgResults.length} benar
                </span>
              )}
            </div>

            {!res ? (
              <div className="p-6 text-center text-xs text-slate-500">
                Belum ada hasil pemindaian OCR untuk {student.name}. Klik "Scan &amp; Koreksi OCR" setelah memuat gambar LJK.
              </div>
            ) : (
              <div className="max-h-[340px] overflow-y-auto divide-y divide-slate-100">
                {res.pgResults.map((item) => (
                  <div
                    key={item.number}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 font-mono text-xs font-semibold text-slate-500 tabular-nums">
                        #{String(item.number).padStart(2, '0')}
                      </span>
                      <div className="flex items-center gap-1">
                        {visibleOptions.map((opt) => {
                          const isSelected = item.detectedAnswer === opt;
                          const isKey = item.correctAnswer === opt;
                          return (
                            <button
                              key={opt}
                              type="button"
                              onClick={() => handleOverridePG(item.number, opt)}
                              aria-label={`Ubah jawaban soal ${item.number} menjadi ${opt}`}
                              className={`h-7 w-7 rounded-md font-mono text-xs font-semibold transition-colors ${
                                isSelected
                                  ? item.isCorrect
                                    ? 'bg-emerald-700 text-white'
                                    : 'bg-red-600 text-white'
                                  : isKey
                                    ? 'border border-emerald-400 bg-emerald-50 text-emerald-800'
                                    : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              {opt}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="flex items-center gap-4 text-xs">
                      <span className="font-mono text-slate-500">
                        Kunci: <strong className="text-slate-900">{item.correctAnswer}</strong>
                      </span>
                      <span
                        className={`inline-flex w-16 items-center gap-1 font-medium ${
                          item.isCorrect ? 'text-emerald-700' : 'text-red-600'
                        }`}
                      >
                        {item.isCorrect ? (
                          <>
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            Benar
                          </>
                        ) : (
                          <>
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                            Salah
                          </>
                        )}
                      </span>
                      <span className="w-12 text-right font-mono font-semibold text-slate-900 tabular-nums">
                        +{item.score}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Essay Breakdown */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="text-sm font-semibold text-slate-900">
                Hasil OCR &amp; Penilaian Essay ({examConfig.essayQuestions.length} Soal)
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Transkripsi tulisan dan skor dapat disesuaikan langsung sesuai kebijakan guru.
              </p>
            </div>

            {!res ? (
              <div className="p-6 text-center text-xs text-slate-500">
                Hasil transkripsi dan penilaian essay akan tampil di sini setelah scan OCR selesai.
              </div>
            ) : res.essayResults.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                Ujian ini tidak memiliki soal Essay.
              </div>
            ) : (
              <div className="divide-y divide-slate-200">
                {res.essayResults.map((er) => {
                  const keyInfo = examConfig.essayQuestions.find(
                    (eq) => eq.number === er.number,
                  );
                  return (
                    <div key={er.number} className="p-5 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold text-slate-900">
                            Essay No. {er.number}
                            {keyInfo?.prompt ? ` — ${keyInfo.prompt}` : ''}
                          </p>
                          {keyInfo?.rubric && (
                            <p className="mt-0.5 text-xs text-slate-500">
                              Rubrik: {keyInfo.rubric}
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <label
                            htmlFor={`essay-score-${er.number}`}
                            className="text-xs font-medium text-slate-600"
                          >
                            Skor:
                          </label>
                          <input
                            id={`essay-score-${er.number}`}
                            type="number"
                            min={0}
                            max={er.maxWeight}
                            step="0.5"
                            value={er.score}
                            onChange={(e) =>
                              handleOverrideEssayScore(
                                er.number,
                                Number(e.target.value) || 0,
                              )
                            }
                            className="w-20 rounded-lg border border-slate-200 px-2.5 py-1 text-right font-mono text-sm font-semibold text-slate-900 tabular-nums focus:border-teal-600 focus:outline-none"
                          />
                          <span className="font-mono text-xs text-slate-500 tabular-nums">
                            / {er.maxWeight}
                          </span>
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor={`essay-text-${er.number}`}
                          className="block text-xs font-medium text-slate-600"
                        >
                          Transkripsi Jawaban Siswa (OCR):
                        </label>
                        <textarea
                          id={`essay-text-${er.number}`}
                          rows={2}
                          value={er.transcribedText}
                          onChange={(e) =>
                            handleOverrideEssayText(er.number, e.target.value)
                          }
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-900 focus:border-teal-600 focus:bg-white focus:outline-none"
                        />
                      </div>

                      <p className="text-xs text-slate-600">
                        <strong className="font-medium text-slate-800">Evaluasi:</strong>{' '}
                        {er.feedback}
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={confirmSheetWriteOpen}
        title={`Rekam nilai ${student.name} ke Google Sheets?`}
        description={`Aplikasi akan menulis atau memperbarui baris siswa (NIS ${student.nis}) pada tab "${sheetConnection?.sheetTitle}" di "${sheetConnection?.spreadsheetTitle}".`}
        details={
          res
            ? [
                `Skor PG: ${res.pgScore}/${pgMax}`,
                `Skor Essay: ${res.essayScore}/${essayMax}`,
                `Total Skor: ${res.totalScore}/${res.maxTotalScore} (Nilai: ${normalized100})`,
              ]
            : undefined
        }
        confirmLabel="Ya, Rekam Sekarang"
        loading={isSyncingSheet}
        onConfirm={handleConfirmManualSheetWrite}
        onCancel={() => setConfirmSheetWriteOpen(false)}
      />

      <LjkFormatModal
        open={formatModalOpen}
        examConfig={examConfig}
        template={templateSettings}
        onUpdateTemplate={onUpdateTemplateSettings}
        onClose={() => setFormatModalOpen(false)}
      />
    </div>
  );
}
