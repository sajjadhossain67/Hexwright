import React from 'react';
import ReactDOM from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import './styles/liquid-glass.css';
import { initMonacoOffline } from './lib/monacoSetup';
import { App } from './App';

initMonacoOffline();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
