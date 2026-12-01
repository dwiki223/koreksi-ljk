import type { ExamConfig, PGOption, StudentRecord } from '../types';

const OPTIONS: PGOption[] = ['A', 'B', 'C', 'D', 'E'];

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
): number {
  const words = text.split(/\s+/);
  let line = '';
  let currY = y;

  for (let i = 0; i < words.length; i++) {
    const testLine = line ? `${line} ${words[i]}` : words[i];
    const metrics = ctx.measureText(testLine);
    if (metrics.width > maxWidth && line) {
      ctx.fillText(line, x, currY);
      line = words[i];
      currY += lineHeight;
    } else {
      line = testLine;
    }
  }
  if (line) {
    ctx.fillText(line, x, currY);
    currY += lineHeight;
  }
  return currY;
}

export function generateLjkSheetImage(
  config: ExamConfig,
  student?: StudentRecord | null,
  mode: 'filled-demo' | 'blank-template' = 'filled-demo',
): string {
  const width = 1200;
  const pgCols = config.pgQuestions.length > 20 ? 2 : 1;
  const rowsPerCol = pgCols === 2 ? Math.ceil(config.pgQuestions.length / 2) : config.pgQuestions.length;
  const pgSectionHeight = Math.max(220, rowsPerCol * 38 + 80);
  const essaySectionHeight = Math.max(160, config.essayQuestions.length * 165 + 70);
  const height = 270 + pgSectionHeight + essaySectionHeight + 80;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // Paper background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  // Outer form frame
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2;
  ctx.strokeRect(36, 36, width - 72, height - 72);

  // Fiducial alignment markers (4 corners)
  const markers: [number, number][] = [
    [52, 52],
    [width - 76, 52],
    [52, height - 76],
    [width - 76, height - 76],
  ];
  ctx.fillStyle = '#0f172a';
  for (const [mx, my] of markers) {
    ctx.fillRect(mx, my, 24, 24);
  }

  // Header
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 26px sans-serif';
  ctx.fillText('LEMBAR JAWABAN KOMPUTER (LJK) & ESSAY', 100, 82);

  ctx.font = '16px sans-serif';
  ctx.fillStyle = '#334155';
  ctx.fillText(`${config.title} — ${config.subject}`, 100, 110);

  // Student info box
  ctx.strokeStyle = '#64748b';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(100, 132, width - 200, 96);

  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('NAMA SISWA :', 120, 166);
  ctx.fillText('NIS        :', 120, 202);
  ctx.fillText('KELAS      :', 720, 166);
  ctx.fillText('TANGGAL    :', 720, 202);

  if (mode === 'filled-demo' && student) {
    ctx.fillStyle = '#1e293b';
    ctx.font = 'italic 20px Georgia, serif';
    ctx.fillText(student.name, 250, 166);
    ctx.fillText(student.nis, 250, 202);
    ctx.fillText(student.className, 845, 166);
    ctx.fillText(new Date().toLocaleDateString('id-ID'), 845, 202);
  }

  // PG Section Header
  const pgTop = 264;
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('BAGIAN I — PILIHAN GANDA (HITAMKAN BULATAN DENGAN PENUH)', 100, pgTop);

  const visibleOpts = OPTIONS.slice(0, config.pgOptionsCount);
  const colWidth = pgCols === 2 ? 480 : 620;

  // Pick realistic deterministic errors for demo based on student NIS hash
  const seedNum = student ? student.nis.split('').reduce((a, c) => a + c.charCodeAt(0), 0) : 7;

  config.pgQuestions.forEach((q, idx) => {
    const colIdx = pgCols === 2 ? Math.floor(idx / rowsPerCol) : 0;
    const rowIdx = pgCols === 2 ? idx % rowsPerCol : idx;
    const baseX = 110 + colIdx * colWidth;
    const y = pgTop + 42 + rowIdx * 38;

    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 16px monospace';
    ctx.fillText(`${String(q.number).padStart(2, '0')}.`, baseX, y + 6);

    // Decide simulated student answer
    let chosenAnswer: PGOption | null = null;
    if (mode === 'filled-demo') {
      const shouldMistake = (q.number + seedNum) % 5 === 0;
      if (shouldMistake) {
        const wrongIdx = (OPTIONS.indexOf(q.answer) + 1) % config.pgOptionsCount;
        chosenAnswer = visibleOpts[wrongIdx];
      } else {
        chosenAnswer = q.answer;
      }
    }

    visibleOpts.forEach((opt, optIdx) => {
      const cx = baseX + 68 + optIdx * 54;
      const cy = y;
      const isFilled = chosenAnswer === opt;

      ctx.beginPath();
      ctx.arc(cx, cy, 13, 0, Math.PI * 2);
      if (isFilled) {
        ctx.fillStyle = '#111827';
        ctx.fill();
      } else {
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = '#475569';
        ctx.font = '13px sans-serif';
        ctx.fillText(opt, cx - 4.5, cy + 4.5);
      }
    });
  });

  // Essay Section
  const essayTop = pgTop + pgSectionHeight + 24;
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('BAGIAN II — JAWABAN ESSAY / URAIAN', 100, essayTop);

  const sampleEssayAnswers = [
    'Fotosintesis adalah proses pembentukan zat makanan glukosa (C6H12O6) dan oksigen (O2) oleh tumbuhan berklorofil dengan bantuan cahaya matahari dari air (H2O) dan karbon dioksida (CO2).',
    'Konduksi adalah perpindahan panas melalui zat padat tanpa disertai perpindahan partikelnya, contohnya sendok logam menjadi panas saat mengaduk air panas. Konveksi terjadi pada zat cair/gas dengan aliran partikel seperti air mendidih. Radiasi adalah pancaran panas tanpa medium seperti panas matahari.',
    'Energi kinetik dipengaruhi oleh massa dan kecepatan benda, sedangkan energi potensial gravitasi bergantung pada massa, percepatan gravitasi, dan ketinggian benda dari permukaan acuan.',
  ];

  config.essayQuestions.forEach((eq, idx) => {
    const boxY = essayTop + 26 + idx * 165;
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(100, boxY, width - 200, 145);

    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 15px sans-serif';
    ctx.fillText(`Essay No. ${eq.number} (Bobot Maks: ${eq.weight}) — ${eq.prompt.slice(0, 78)}`, 116, boxY + 24);

    // Faint ruled lines
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    for (let l = 0; l < 3; l++) {
      const ly = boxY + 58 + l * 30;
      ctx.beginPath();
      ctx.moveTo(116, ly);
      ctx.lineTo(width - 116, ly);
      ctx.stroke();
    }

    if (mode === 'filled-demo') {
      ctx.fillStyle = '#1e3a8a';
      ctx.font = 'italic 18px Georgia, serif';
      const demoAnswer =
        sampleEssayAnswers[idx % sampleEssayAnswers.length] ||
        eq.rubric ||
        'Jawaban uraian siswa yang menjelaskan konsep utama secara runtut dan tepat.';
      wrapText(ctx, demoAnswer, 122, boxY + 52, width - 250, 30);
    }
  });

  return canvas.toDataURL('image/png');
}
