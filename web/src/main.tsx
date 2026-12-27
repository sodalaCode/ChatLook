import '@fontsource-variable/hanken-grotesk';
import './styles.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { queries } from './api.ts';
import { App } from './app.tsx';
import { UiProvider } from './ui.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={queries}><UiProvider><App /></UiProvider></QueryClientProvider></StrictMode>,
);
