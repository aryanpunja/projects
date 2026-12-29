# ExamForge

Turn a PDF or an image of study material into a practice set, a timed test or a GATE-style paper.

## Why I built it

The idea came to me when I realized that theoretical material is best retained when you actively recall it in an exam-like environment.

## Features

- Reads PDFs, and images through OCR
- Practice, Test and GATE modes (MCQ, MSQ and NAT with negative marking)
- Question palette, mark for review, auto-submit on time out
- Result analysis, saved history and retakes of missed questions

## Run it

```bash
npm install
cp .env.example .env   # add your API key and a model ID
npm run dev
```

The key stays on the local dev server and never reaches the browser.
