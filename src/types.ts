export type PGOption = 'A' | 'B' | 'C' | 'D' | 'E';

export interface PGQuestionKey {
  number: number;
  answer: PGOption;
  weight: number;
}

export interface EssayQuestionKey {
  number: number;
  prompt: string;
  rubric: string;
  weight: number;
}

export interface ExamConfig {
  id: string;
  title: string;
  subject: string;
  passingGrade: number;
  pgOptionsCount: 4 | 5;
  pgQuestions: PGQuestionKey[];
  essayQuestions: EssayQuestionKey[];
}

export interface PGResultItem {
  number: number;
  detectedAnswer: string;
  correctAnswer: PGOption;
  isCorrect: boolean;
  score: number;
  maxWeight: number;
  confidence?: 'high' | 'medium' | 'low';
}

export interface EssayResultItem {
  number: number;
  transcribedText: string;
  score: number;
  maxWeight: number;
  feedback: string;
}

export interface StudentScanResult {
  scannedAt: string;
  detectedSheetName?: string;
  detectedSheetNis?: string;
  imagePreviewDataUrl?: string;
  pgResults: PGResultItem[];
  essayResults: EssayResultItem[];
  pgScore: number;
  essayScore: number;
  totalScore: number;
  maxTotalScore: number;
}

export interface StudentRecord {
  id: string;
  nis: string;
  name: string;
  className: string;
  status: 'pending' | 'graded';
  result?: StudentScanResult;
  syncedToSheetAt?: string;
  syncedToExcelAt?: string;
}

export type AppView = 'scanner' | 'students' | 'keys' | 'spreadsheet';

export interface GoogleSheetConnection {
  spreadsheetId: string;
  spreadsheetTitle: string;
  spreadsheetUrl: string;
  sheetTitle: string;
  availableSheets: string[];
  autoSync: boolean;
  lastSyncedAt?: string;
}
