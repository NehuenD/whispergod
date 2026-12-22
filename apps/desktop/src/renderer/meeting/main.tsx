import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { AppLocaleProvider } from '../locale.js';
import './capture.js';
import './styles.css';

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <AppLocaleProvider>
      <App />
    </AppLocaleProvider>
  </StrictMode>,
);
