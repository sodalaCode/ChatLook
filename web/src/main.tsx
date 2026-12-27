import '@fontsource-variable/hanken-grotesk';
import './styles.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { isRtl, setLanguage } from '../../shared/i18n.ts';
import { queries } from './api.ts';
import { App } from './app.tsx';
import { UiProvider } from './ui.tsx';

// Until the server has told us the chosen language.
await setLanguage('system', navigator.languages);
document.documentElement.dir = isRtl() ? 'rtl' : 'ltr';
createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={queries}><UiProvider><App /></UiProvider></QueryClientProvider></StrictMode>,
);
