import { getEnv } from '../src/config/env.js';
import {
  checkNvidiaConnectivity,
  extractProfileFromCvText,
} from '../src/services/nemotron.service.js';
import { AppError } from '../src/utils/appError.js';

const SYNTHETIC_CV_PROBE = [
  'Candidate: Synthetic Verification Profile',
  'Location: Local Test',
  'Education: B.Tech Computer Science, Example Institute (2022 - 2026)',
  'Project: LogIndex - Built a query service using TypeScript and PostgreSQL',
  'Skills: TypeScript, Docker',
].join('\n');

async function main(): Promise<void> {
  const env = getEnv();

  console.log(
    `[nvidia-check] Server-side NVIDIA_API_KEY loaded=${env.NVIDIA_API_KEY.length > 0}, model=${env.NVIDIA_MODEL}, baseUrl=${env.NVIDIA_BASE_URL}`,
  );

  try {
    const ping = await checkNvidiaConnectivity();
    console.log(`[nvidia-check] Connectivity OK (HTTP ${ping.status}, model=${ping.model}).`);

    const profile = await extractProfileFromCvText(SYNTHETIC_CV_PROBE);
    console.log(
      `[nvidia-check] Extraction OK (skills=${profile.skills.length}, educations=${profile.educations.length}, projects=${profile.projects.length}, experiences=${profile.experiences.length}).`,
    );
  } catch (error) {
    if (error instanceof AppError) {
      console.error(
        `[nvidia-check] FAILED (${error.statusCode} ${error.code}): ${error.message}`,
      );
      process.exitCode = 1;
      return;
    }

    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[nvidia-check] FAILED (unexpected): ${message}`);
    process.exitCode = 1;
  }
}

void main();
