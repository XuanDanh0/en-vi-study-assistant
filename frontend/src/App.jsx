import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deleteSession, getAllSessions, mutateSession, saveSession } from './db.js';

function makeId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function formatClock(dateOrNumber) {
  return new Intl.DateTimeFormat('vi-VN', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date(dateOrNumber));
}

function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((n) => String(n).padStart(2, '0')).join(':');
}

function getEnglish(session) {
  if (typeof session?.englishTranscript === 'string') return session.englishTranscript;
  return (session?.entries || []).map((entry) => entry.english || '').filter(Boolean).join('\n\n');
}

function getVietnamese(session) {
  if (typeof session?.vietnameseTranscript === 'string') return session.vietnameseTranscript;
  return (session?.entries || []).map((entry) => entry.vietnamese || '').filter(Boolean).join('\n\n');
}

function createSession(title = '') {
  const now = Date.now();
  return {
    id: makeId(),
    title: title.trim() || `Buổi học ${new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(now)}`,
    createdAt: now,
    updatedAt: now,
    status: 'ready',
    captureMode: 'computer',
    englishTranscript: '',
    vietnameseTranscript: '',
    // Keep entries for compatibility with sessions saved by the earlier MVP.
    entries: [],
  };
}

function buildTranscript(session, scope = 'both', format = 'markdown') {
  if (!session) return '';
  const heading = (text, level = 2) => format === 'txt' ? text : `${'#'.repeat(level)} ${text}`;
  const lines = [
    format === 'txt' ? session.title : `# ${session.title}`,
    `Ngày tạo: ${new Date(session.createdAt).toLocaleString('vi-VN')}`,
    `Nguồn thu âm: ${{ computer: 'Computer Audio', microphone: 'Microphone laptop', both: 'Computer Audio + Microphone' }[session.captureMode || 'computer']}`,
    '',
  ];
  if (scope === 'both' || scope === 'english') {
    lines.push(heading('ORIGINAL ENGLISH'), getEnglish(session) || '[Chưa có transcript tiếng Anh]', '');
  }
  if (scope === 'both' || scope === 'vietnamese') {
    lines.push(heading('BẢN DỊCH TIẾNG VIỆT'), getVietnamese(session) || '[Chưa có bản dịch tiếng Việt]', '');
  }
  return lines.join('\n').trimEnd();
}

function safeFilename(value) {
  return (value || 'transcript')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-_]+/gi, '-')
    .replace(/^-|-$/g, '') || 'transcript';
}

async function writeClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* use the legacy fallback below */ }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) throw new Error('Trình duyệt không cho phép sao chép nội dung.');
}

function downloadBlob(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function applySourceTranscriptEvent(store, event) {
  const itemKey = `${event.item_id || 'item'}:${event.content_index ?? 0}`;
  if (!store.items.has(itemKey)) {
    store.order.push(itemKey);
    store.items.set(itemKey, '');
  }
  const previous = store.items.get(itemKey) || '';
  if (event.type === 'conversation.item.input_audio_transcription.delta') {
    store.items.set(itemKey, previous + (event.delta || ''));
  } else if (event.type === 'conversation.item.input_audio_transcription.completed') {
    // The completed event is the authoritative final segment. Replace its deltas
    // instead of appending the full transcript a second time.
    store.items.set(itemKey, event.transcript || previous);
  }
  return store.order.map((key) => store.items.get(key) || '').filter(Boolean).join('\n');
}

function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export default function App() {
  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [englishText, setEnglishText] = useState('');
  const [vietnameseText, setVietnameseText] = useState('');
  const [isListening, setIsListening] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [playTranslation, setPlayTranslation] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [search, setSearch] = useState('');
  const [sessionTitle, setSessionTitle] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [apiReady, setApiReady] = useState(null);
  const [copyMode, setCopyMode] = useState('both');
  const [captureMode, setCaptureMode] = useState('computer');
  const [showPromptModal, setShowPromptModal] = useState(false);
  const [generatedPrompt, setGeneratedPrompt] = useState('');
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  const pcRef = useRef(null);
  const transcriptionPcRef = useRef(null);
  const transcriptionVadRef = useRef(null);
  const transcriptionBaseTextRef = useRef('');
  const transcriptionItemsRef = useRef({ order: [], items: new Map() });
  const exportMenuRef = useRef(null);
  // sourceStreamRef is the single audio stream sent to OpenAI. For 'both',
  // it is a Web Audio mix of the computer and laptop microphone inputs.
  const sourceStreamRef = useRef(null);
  const captureResourcesRef = useRef({ streams: [], audioContext: null, watchedTracks: [] });
  const remoteAudioRef = useRef(null);
  const activeSessionIdRef = useRef(null);
  const englishRef = useRef('');
  const vietnameseRef = useRef('');
  const persistTimerRef = useRef(null);
  const persistQueueRef = useRef(Promise.resolve());
  const startedAtRef = useRef(null);
  const elapsedBeforeStartRef = useRef(0);
  const stoppingRef = useRef(false);

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId) || null,
    [sessions, activeSessionId],
  );

  const updateSessionLocal = useCallback((updated) => {
    if (!updated) return;
    setSessions((current) => [updated, ...current.filter((item) => item.id !== updated.id)]
      .sort((a, b) => b.updatedAt - a.updatedAt));
  }, []);

  const persistSnapshot = useCallback((status) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return Promise.resolve();
    const snapshot = {
      englishTranscript: englishRef.current,
      vietnameseTranscript: vietnameseRef.current,
      status,
    };
    persistQueueRef.current = persistQueueRef.current.then(async () => {
      const updated = await mutateSession(sessionId, (session) => ({
        ...session,
        ...snapshot,
        updatedAt: Date.now(),
      }));
      updateSessionLocal(updated);
    }).catch((err) => {
      setError(`Không lưu được transcript vào trình duyệt: ${err.message}`);
    });
    return persistQueueRef.current;
  }, [updateSessionLocal]);

  const schedulePersist = useCallback(() => {
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      void persistSnapshot('listening');
    }, 450);
  }, [persistSnapshot]);

  const flushPersist = useCallback(async (status) => {
    if (persistTimerRef.current) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    await persistSnapshot(status);
  }, [persistSnapshot]);

  useEffect(() => {
    getAllSessions()
      .then((loaded) => {
        setSessions(loaded);
        if (loaded.length) {
          const first = loaded[0];
          setActiveSessionId(first.id);
          setCaptureMode(first.captureMode || 'computer');
          activeSessionIdRef.current = first.id;
          englishRef.current = getEnglish(first);
          vietnameseRef.current = getVietnamese(first);
          setEnglishText(englishRef.current);
          setVietnameseText(vietnameseRef.current);
        }
      })
      .catch((err) => setError(`Không tải được lịch sử: ${err.message}`));

    fetch('/api/health')
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('Backend chưa sẵn sàng.')))
      .then((data) => setApiReady(Boolean(data.openai_configured)))
      .catch(() => setApiReady(false));
  }, []);

  useEffect(() => {
    if (!isListening || !startedAtRef.current) return undefined;
    const timer = window.setInterval(() => {
      const running = Math.floor((Date.now() - startedAtRef.current) / 1000);
      setElapsed(elapsedBeforeStartRef.current + running);
    }, 500);
    return () => window.clearInterval(timer);
  }, [isListening]);

  useEffect(() => {
    if (remoteAudioRef.current) remoteAudioRef.current.muted = !playTranslation;
  }, [playTranslation]);

  useEffect(() => {
    const closeMenu = (event) => {
      if (event.type === 'keydown' && event.key !== 'Escape') return;
      if (event.type === 'pointerdown' && exportMenuRef.current?.contains(event.target)) return;
      setExportMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeMenu);
    document.addEventListener('keydown', closeMenu);
    return () => {
      document.removeEventListener('pointerdown', closeMenu);
      document.removeEventListener('keydown', closeMenu);
    };
  }, []);

  const selectSession = useCallback((sessionId) => {
    if (isListening || isConnecting) return;
    const session = sessions.find((item) => item.id === sessionId);
    setActiveSessionId(sessionId);
    setCaptureMode(session.captureMode || 'computer');
    activeSessionIdRef.current = sessionId;
    englishRef.current = getEnglish(session);
    vietnameseRef.current = getVietnamese(session);
    transcriptionBaseTextRef.current = englishRef.current;
    transcriptionItemsRef.current = { order: [], items: new Map() };
    setEnglishText(englishRef.current);
    setVietnameseText(vietnameseRef.current);
    setNotice('');
    setError('');
    setElapsed(0);
  }, [isConnecting, isListening, sessions]);

  const ensureSession = useCallback(async () => {
    if (activeSessionIdRef.current && sessions.some((item) => item.id === activeSessionIdRef.current)) {
      return activeSessionIdRef.current;
    }
    const next = createSession(sessionTitle);
    await saveSession(next);
    setSessions((current) => [next, ...current]);
    setActiveSessionId(next.id);
    activeSessionIdRef.current = next.id;
    englishRef.current = '';
    vietnameseRef.current = '';
    transcriptionBaseTextRef.current = '';
    transcriptionItemsRef.current = { order: [], items: new Map() };
    setEnglishText('');
    setVietnameseText('');
    setSessionTitle('');
    return next.id;
  }, [sessions, sessionTitle]);

  const cleanupCapture = useCallback(async (finalStatus = 'completed') => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    startedAtRef.current = null;

    const stream = sourceStreamRef.current;
    sourceStreamRef.current = null;
    const resources = captureResourcesRef.current;
    captureResourcesRef.current = { streams: [], audioContext: null, watchedTracks: [] };
    const streamsToStop = [...(resources.streams || [])];
    if (stream && !streamsToStop.includes(stream)) streamsToStop.push(stream);
    const stoppedTracks = new Set();
    for (const capturedStream of streamsToStop) {
      for (const track of capturedStream.getTracks()) {
        if (stoppedTracks.has(track)) continue;
        stoppedTracks.add(track);
        try { track.stop(); } catch { /* already stopped */ }
      }
    }
    if (resources.audioContext && resources.audioContext.state !== 'closed') {
      try { await resources.audioContext.close(); } catch { /* already closed */ }
    }

    const pc = pcRef.current;
    pcRef.current = null;
    if (pc) {
      try { pc.close(); } catch { /* already closed */ }
    }

    const transcriptionVad = transcriptionVadRef.current;
    transcriptionVadRef.current = null;
    if (transcriptionVad?.timer) window.clearInterval(transcriptionVad.timer);
    if (transcriptionVad?.context && transcriptionVad.context.state !== 'closed') {
      try { await transcriptionVad.context.close(); } catch { /* already closed */ }
    }
    const transcriptionPc = transcriptionPcRef.current;
    transcriptionPcRef.current = null;
    if (transcriptionPc) {
      try { transcriptionPc.close(); } catch { /* already closed */ }
    }

    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }

    setIsListening(false);
    setIsPaused(false);
    setIsConnecting(false);
    await flushPersist(finalStatus);
    setNotice(finalStatus === 'paused'
      ? 'Đã tạm dừng. Transcript được giữ lại.'
      : 'Đã kết thúc phiên. Transcript tiếng Anh và bản dịch đã được lưu trên trình duyệt này.');
    stoppingRef.current = false;
  }, [flushPersist]);

  const startCapture = useCallback(async () => {
    setError('');
    setNotice('');
    if (apiReady === false) {
      setError('Chưa kết nối được OpenAI backend. Hãy kiểm tra API key và cửa sổ Terminal backend.');
      return;
    }

    const needsComputerAudio = captureMode === 'computer' || captureMode === 'both';
    const needsMicrophone = captureMode === 'microphone' || captureMode === 'both';

    if (needsComputerAudio && !navigator.mediaDevices?.getDisplayMedia) {
      setError('Trình duyệt không hỗ trợ Screen Capture API. Hãy dùng Google Chrome hoặc Microsoft Edge mới trên localhost/HTTPS.');
      return;
    }
    if (needsMicrophone && !navigator.mediaDevices?.getUserMedia) {
      setError('Trình duyệt không hỗ trợ micro. Hãy dùng Chrome hoặc Edge mới và kiểm tra quyền microphone.');
      return;
    }

    setIsConnecting(true);
    let computerStream = null;
    let microphoneStream = null;
    let audioContext = null;
    let outboundStream = null;

    try {
      // Create one AudioContext immediately inside the user's click gesture.
      // It is reused for source mixing (when needed) and the transcription VAD
      // analyser. This avoids creating a suspended context after network awaits.
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) throw new Error('Trình duyệt không hỗ trợ Web Audio API cần cho nhận diện tiếng Anh.');
      audioContext = new AudioContextClass();
      void audioContext.resume().catch(() => {});

      // Ask for capture permissions directly from this click handler before
      // awaiting IndexedDB/network work; getDisplayMedia requires user activation.
      // Ask only for the sources selected by the user.
      if (needsComputerAudio) {
        const captureAudio = {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };
        const displayOptions = {
          video: true,
          audio: captureAudio,
          systemAudio: 'include',
          surfaceSwitching: 'include',
        };
        if (navigator.mediaDevices.getSupportedConstraints?.().suppressLocalAudioPlayback) {
          captureAudio.suppressLocalAudioPlayback = false;
        }
        computerStream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
        if (!computerStream.getAudioTracks().length) {
          throw new Error('Nguồn bạn chọn không có audio. Hãy chọn Chrome Tab và bật “Share tab audio”, hoặc chọn màn hình có tùy chọn chia sẻ system audio.');
        }
      }

      if (needsMicrophone) {
        microphoneStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        if (!microphoneStream.getAudioTracks().length) {
          throw new Error('Không tìm thấy audio track từ microphone laptop. Hãy kiểm tra thiết bị đầu vào và quyền micro.');
        }
      }

      if (captureMode === 'both') {
        // Mix computer/tab audio and room microphone into one WebRTC audio track.
        // Mic echo cancellation is enabled to reduce the laptop speakers being
        // captured a second time. The two sources are attenuated to avoid clipping.
        await audioContext.resume();
        const destination = audioContext.createMediaStreamDestination();
        const computerGain = audioContext.createGain();
        const microphoneGain = audioContext.createGain();
        computerGain.gain.value = 0.72;
        microphoneGain.gain.value = 0.62;

        const computerSource = audioContext.createMediaStreamSource(new MediaStream(computerStream.getAudioTracks()));
        const microphoneSource = audioContext.createMediaStreamSource(new MediaStream(microphoneStream.getAudioTracks()));
        computerSource.connect(computerGain).connect(destination);
        microphoneSource.connect(microphoneGain).connect(destination);
        outboundStream = destination.stream;
      } else if (captureMode === 'microphone') {
        outboundStream = microphoneStream;
      } else {
        outboundStream = computerStream;
      }

      await ensureSession();
      transcriptionBaseTextRef.current = englishRef.current;
      transcriptionItemsRef.current = { order: [], items: new Map() };

      sourceStreamRef.current = outboundStream;
      captureResourcesRef.current = {
        streams: [computerStream, microphoneStream].filter(Boolean),
        audioContext,
        watchedTracks: [],
      };

      const sessionResponse = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capture_mode: captureMode }),
      });
      const sessionData = await sessionResponse.json().catch(() => ({}));
      if (!sessionResponse.ok || !sessionData.client_secret) {
        throw new Error(sessionData.detail || 'Không tạo được OpenAI Realtime session.');
      }

      const pc = new RTCPeerConnection();
      pcRef.current = pc;
      const events = pc.createDataChannel('oai-events');
      const translatedAudio = new Audio();
      translatedAudio.autoplay = true;
      translatedAudio.muted = !playTranslation;
      remoteAudioRef.current = translatedAudio;

      pc.ontrack = (event) => {
        translatedAudio.srcObject = event.streams[0];
        if (playTranslation) {
          translatedAudio.play().catch(() => {
            setNotice('Phiên dịch đã kết nối. Nhấn bật “Phát giọng dịch” để nghe âm thanh tiếng Việt.');
          });
        }
      };

      events.onmessage = (message) => {
        let event;
        try { event = JSON.parse(message.data); } catch { return; }

        if (event.type === 'session.output_transcript.delta' && event.delta) {
          vietnameseRef.current += event.delta;
          setVietnameseText(vietnameseRef.current);
          schedulePersist();
        } else if (event.type === 'error') {
          const messageText = event.error?.message || event.error?.code || 'OpenAI Realtime báo lỗi.';
          setError(`OpenAI Realtime: ${messageText}`);
        } else if (event.type === 'session.created' || event.type === 'session.updated') {
          const sourceLabel = captureMode === 'microphone' ? 'micro laptop'
            : captureMode === 'both' ? 'Computer Audio + micro laptop' : 'âm thanh máy tính';
          setNotice(`OpenAI Realtime đã kết nối. Đang nhận ${sourceLabel}.`);
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
          setError('Kết nối OpenAI Realtime bị gián đoạn. Hãy kết thúc phiên và thử kết nối lại.');
        }
      };

      for (const track of outboundStream.getAudioTracks()) pc.addTrack(track, outboundStream);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const sdpResponse = await fetch('https://api.openai.com/v1/realtime/translations/calls', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionData.client_secret}`,
          'Content-Type': 'application/sdp',
        },
        body: offer.sdp,
      });
      if (!sdpResponse.ok) {
        const detail = await sdpResponse.text();
        throw new Error(`OpenAI không kết nối được WebRTC (${sdpResponse.status}): ${detail.slice(0, 500)}`);
      }
      await pc.setRemoteDescription({ type: 'answer', sdp: await sdpResponse.text() });

      // Dedicated English transcription session. This is independent from the
      // translation session so slow source captions cannot block Vietnamese output.
      let transcriptionStatusMessage = 'Luồng nhận diện tiếng Anh đã kết nối.';
      try {
        const transcriptionSecretResponse = await fetch('/api/transcription-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ capture_mode: captureMode }),
        });
        const transcriptionSecretData = await transcriptionSecretResponse.json().catch(() => ({}));
        if (!transcriptionSecretResponse.ok || !transcriptionSecretData.client_secret) {
          throw new Error(transcriptionSecretData.detail || 'Không tạo được phiên nhận diện tiếng Anh.');
        }

        const transcriptionPc = new RTCPeerConnection();
        transcriptionPcRef.current = transcriptionPc;
        const transcriptionEvents = transcriptionPc.createDataChannel('oai-transcription-events');

        transcriptionEvents.onmessage = (message) => {
          let sourceEvent;
          try { sourceEvent = JSON.parse(message.data); } catch { return; }
          if (
            sourceEvent.type === 'conversation.item.input_audio_transcription.delta' ||
            sourceEvent.type === 'conversation.item.input_audio_transcription.completed'
          ) {
            const segments = applySourceTranscriptEvent(transcriptionItemsRef.current, sourceEvent);
            const combined = [transcriptionBaseTextRef.current, segments].filter(Boolean).join('\n');
            englishRef.current = combined;
            setEnglishText(combined);
            schedulePersist();
          } else if (sourceEvent.type === 'error') {
            const detail = sourceEvent.error?.message || sourceEvent.error?.code || 'Lỗi nhận diện tiếng Anh.';
            setNotice(`Luồng tiếng Việt vẫn hoạt động; luồng transcript tiếng Anh báo lỗi: ${detail}`);
          }
        };

        transcriptionPc.onconnectionstatechange = () => {
          if (transcriptionPc.connectionState === 'failed' || transcriptionPc.connectionState === 'disconnected') {
            setNotice('Kết nối nhận diện tiếng Anh bị gián đoạn. Luồng dịch tiếng Việt có thể vẫn tiếp tục. Hãy kết thúc và kết nối lại.');
          }
        };

        for (const track of outboundStream.getAudioTracks()) {
          transcriptionPc.addTrack(track, new MediaStream([track]));
        }

        const transcriptionOffer = await transcriptionPc.createOffer();
        await transcriptionPc.setLocalDescription(transcriptionOffer);
        const transcriptionSdpResponse = await fetch('https://api.openai.com/v1/realtime/calls', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${transcriptionSecretData.client_secret}`,
            'Content-Type': 'application/sdp',
          },
          body: transcriptionOffer.sdp,
        });
        if (!transcriptionSdpResponse.ok) {
          const detail = await transcriptionSdpResponse.text();
          throw new Error(`OpenAI transcription WebRTC (${transcriptionSdpResponse.status}): ${detail.slice(0, 350)}`);
        }
        await transcriptionPc.setRemoteDescription({ type: 'answer', sdp: await transcriptionSdpResponse.text() });

        // Client-side energy detection commits short turns. Reuse the AudioContext
        // created in the original click gesture. Feed the analyser through a zero-
        // gain node so it remains active without playing captured audio locally.
        const vadContext = audioContext;
        if (!vadContext || vadContext.state === 'closed') {
          throw new Error('AudioContext không sẵn sàng cho nhận diện tiếng Anh. Hãy thử tải lại trang.');
        }
        await vadContext.resume();
        const vadSource = vadContext.createMediaStreamSource(outboundStream);
        const analyser = vadContext.createAnalyser();
        const silentGain = vadContext.createGain();
        silentGain.gain.value = 0;
        analyser.fftSize = 2048;
        vadSource.connect(analyser);
        analyser.connect(silentGain).connect(vadContext.destination);
        const samples = new Float32Array(analyser.fftSize);
        const vadState = {
          context: vadContext,
          analyser,
          samples,
          channel: transcriptionEvents,
          hasAudio: false,
          lastVoiceAt: 0,
          lastCommitAt: Date.now(),
          timer: null,
        };
        const commitBuffer = () => {
          if (!vadState.hasAudio || transcriptionEvents.readyState !== 'open') return false;
          transcriptionEvents.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          vadState.hasAudio = false;
          vadState.lastCommitAt = Date.now();
          return true;
        };
        vadState.commitBuffer = commitBuffer;
        vadState.timer = window.setInterval(() => {
          if (transcriptionEvents.readyState !== 'open') return;
          analyser.getFloatTimeDomainData(samples);
          let sum = 0;
          let peak = 0;
          for (let i = 0; i < samples.length; i += 1) {
            const amplitude = Math.abs(samples[i]);
            if (amplitude > peak) peak = amplitude;
            sum += samples[i] * samples[i];
          }
          const rms = Math.sqrt(sum / samples.length);
          const now = Date.now();
          // A laptop mic can capture a quiet lecturer at a much lower level than
          // tab audio. Use a lower threshold plus peak detection to avoid never
          // committing otherwise valid, quiet speech.
          if (rms > 0.0035 || peak > 0.012) {
            vadState.hasAudio = true;
            vadState.lastVoiceAt = now;
          }
          const silenceAfterSpeech = vadState.hasAudio && now - vadState.lastVoiceAt > 550;
          const maximumChunkReached = vadState.hasAudio && now - vadState.lastCommitAt > 3500;
          if (silenceAfterSpeech && now - vadState.lastCommitAt > 800) commitBuffer();
          else if (maximumChunkReached) commitBuffer();
        }, 100);
        transcriptionVadRef.current = vadState;
      } catch (transcriptionError) {
        const transcriptionPc = transcriptionPcRef.current;
        transcriptionPcRef.current = null;
        if (transcriptionPc) {
          try { transcriptionPc.close(); } catch { /* already closed */ }
        }
        const message = transcriptionError.message || 'Không thể khởi động luồng transcript tiếng Anh.';
        transcriptionStatusMessage = `CẢNH BÁO: luồng transcript tiếng Anh chưa hoạt động: ${message}`;
      }

      const sessionId = activeSessionIdRef.current;
      await mutateSession(sessionId, (session) => ({
        ...session,
        status: 'listening',
        captureMode,
        updatedAt: Date.now(),
      })).then(updateSessionLocal);

      startedAtRef.current = Date.now();
      elapsedBeforeStartRef.current = elapsed;
      setIsConnecting(false);
      setIsListening(true);
      setIsPaused(false);
      const sourceLabel = captureMode === 'microphone' ? 'micro laptop'
        : captureMode === 'both' ? 'Computer Audio + micro laptop' : 'âm thanh máy tính';
      setNotice(`Đang nhận ${sourceLabel}. ${transcriptionStatusMessage} Transcript tự động lưu vào lịch sử.`);

      // A user stopping screen sharing or unplugging/turning off the mic ends
      // the source capture. Avoid watching the mixed destination track itself.
      const watchedTracks = [
        ...(computerStream?.getVideoTracks() || []),
        ...(microphoneStream?.getAudioTracks() || []),
      ];
      captureResourcesRef.current.watchedTracks = watchedTracks;
      for (const track of watchedTracks) {
        track.addEventListener('ended', () => {
          if (sourceStreamRef.current === outboundStream) void cleanupCapture('completed');
        }, { once: true });
      }
    } catch (err) {
      const resources = captureResourcesRef.current;
      captureResourcesRef.current = { streams: [], audioContext: null, watchedTracks: [] };
      const streamsToStop = [computerStream, microphoneStream].filter(Boolean);
      for (const stream of streamsToStop) {
        stream.getTracks().forEach((track) => {
          try { track.stop(); } catch { /* already stopped */ }
        });
      }
      if (outboundStream && outboundStream !== computerStream && outboundStream !== microphoneStream) {
        outboundStream.getTracks().forEach((track) => {
          try { track.stop(); } catch { /* already stopped */ }
        });
      }
      if (audioContext && audioContext.state !== 'closed') {
        try { await audioContext.close(); } catch { /* already closed */ }
      }
      sourceStreamRef.current = null;
      const pc = pcRef.current;
      pcRef.current = null;
      if (pc) pc.close();
      // Clean any resources registered before a later step failed.
      for (const stream of resources.streams || []) {
        stream.getTracks().forEach((track) => {
          try { track.stop(); } catch { /* already stopped */ }
        });
      }
      if (resources.audioContext && resources.audioContext !== audioContext && resources.audioContext.state !== 'closed') {
        try { await resources.audioContext.close(); } catch { /* already closed */ }
      }
      setIsConnecting(false);
      setIsListening(false);
      setError(err.message || 'Không thể bắt đầu thu âm thanh.');
      await flushPersist('ready');
    }
  }, [apiReady, captureMode, cleanupCapture, elapsed, ensureSession, flushPersist, playTranslation, schedulePersist, updateSessionLocal]);

  const pauseCapture = useCallback(async () => {
    const stream = sourceStreamRef.current;
    if (!stream) return;
    const vad = transcriptionVadRef.current;
    if (vad?.commitBuffer?.()) await wait(500);
    stream.getAudioTracks().forEach((track) => { track.enabled = false; });
    startedAtRef.current = null;
    setIsListening(false);
    setIsPaused(true);
    await flushPersist('paused');
    setNotice('Đã tạm dừng thu âm thanh. Nhấn Tiếp tục để nghe lại.');
  }, [flushPersist]);

  const resumeCapture = useCallback(() => {
    const stream = sourceStreamRef.current;
    if (!stream?.getAudioTracks().length) {
      setError('Không còn nguồn âm thanh được chia sẻ. Hãy bắt đầu một phiên mới.');
      setIsPaused(false);
      return;
    }
    stream.getAudioTracks().forEach((track) => { track.enabled = true; });
    startedAtRef.current = Date.now();
    elapsedBeforeStartRef.current = elapsed;
    setIsPaused(false);
    setIsListening(true);
    const sourceLabel = captureMode === 'microphone' ? 'micro laptop'
      : captureMode === 'both' ? 'Computer Audio + micro laptop' : 'âm thanh máy tính';
    setNotice(`Đã tiếp tục nhận ${sourceLabel}.`);
  }, [captureMode, elapsed]);

  const stopCapture = useCallback(async () => {
    // Finalize any pending source-transcription chunk before closing either session.
    const vad = transcriptionVadRef.current;
    if (vad?.commitBuffer?.()) await wait(900);
    sourceStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = false; });
    await wait(700);
    await cleanupCapture('completed');
  }, [cleanupCapture]);

  const createNewSession = useCallback(async () => {
    if (isListening || isPaused || isConnecting) await cleanupCapture('completed');
    const next = createSession(sessionTitle);
    await saveSession(next);
    setSessions((current) => [next, ...current]);
    setActiveSessionId(next.id);
    activeSessionIdRef.current = next.id;
    englishRef.current = '';
    vietnameseRef.current = '';
    transcriptionBaseTextRef.current = '';
    transcriptionItemsRef.current = { order: [], items: new Map() };
    setEnglishText('');
    setVietnameseText('');
    setSessionTitle('');
    setElapsed(0);
    setIsPaused(false);
    setNotice('Đã tạo buổi học mới.');
    setError('');
  }, [cleanupCapture, isConnecting, isListening, isPaused, sessionTitle]);

  const getLatestActiveSession = useCallback(() => activeSession ? ({
    ...activeSession,
    englishTranscript: englishText,
    vietnameseTranscript: vietnameseText,
  }) : null, [activeSession, englishText, vietnameseText]);

  const handleCopy = useCallback(async () => {
    const latestSession = getLatestActiveSession();
    if (!latestSession) return;
    const text = copyMode === 'english'
      ? getEnglish(latestSession)
      : copyMode === 'vietnamese'
        ? getVietnamese(latestSession)
        : buildTranscript(latestSession, 'both', 'txt');
    if (!text.trim()) {
      setError('Chưa có transcript thuộc ngôn ngữ đã chọn để sao chép.');
      return;
    }
    try {
      await writeClipboard(text);
      setNotice('Đã sao chép nội dung đã chọn vào clipboard.');
      setError('');
    } catch (err) {
      setError(`Không thể sao chép: ${err.message}`);
    }
  }, [copyMode, getLatestActiveSession]);

  const handleCopyForAI = useCallback(() => {
    const latestSession = getLatestActiveSession();
    if (!latestSession) return;
    const scopeLabel = copyMode === 'english' ? 'chỉ tiếng Anh'
      : copyMode === 'vietnamese' ? 'chỉ tiếng Việt' : 'song ngữ Anh–Việt';
    const prompt = [
      'Bạn là giảng viên đại học và chuyên gia thiết kế tài liệu học tập.',
      'Hãy chuyển transcript bài giảng dưới đây thành một bài học hoàn chỉnh bằng tiếng Việt.',
      '',
      'YÊU CẦU:',
      '1. Bảo toàn đầy đủ ý quan trọng, ví dụ, định nghĩa và quy trình; không tự ý rút gọn nội dung chuyên môn.',
      '2. Sắp xếp nội dung thành các chủ đề và đề mục logic, dễ học.',
      '3. Giải thích thuật ngữ tiếng Anh/chuyên ngành bằng tiếng Việt, giữ thuật ngữ gốc trong ngoặc.',
      '4. Làm rõ định nghĩa, nguyên lý, quy trình, ví dụ và mối liên hệ giữa các khái niệm.',
      '5. Đánh dấu những câu có vẻ nhận diện sai hoặc thiếu; không tự bịa để lấp khoảng trống.',
      '6. Tạo phần tóm tắt, từ khóa, bảng thuật ngữ và 5 câu hỏi ôn tập kèm đáp án.',
      '7. Nếu có cả tiếng Anh và tiếng Việt, đối chiếu hai bản để tìm chỗ dịch thiếu hoặc chưa chính xác.',
      '8. Không biến lời giảng thành nội dung ngoài chủ đề; phân biệt rõ kiến thức người giảng nói và phần giải thích bổ sung.',
      '',
      `PHẠM VI TRANSCRIPT: ${scopeLabel}`,
      `TÊN BUỔI HỌC: ${latestSession.title}`,
      '',
      buildTranscript(latestSession, copyMode, 'txt'),
    ].join('\n');
    setGeneratedPrompt(prompt);
    setShowPromptModal(true);
    setExportMenuOpen(false);
    setError('');
    setNotice('Đã tạo prompt. Hãy xem trước, sao chép hoặc tải file prompt ở cửa sổ vừa mở.');
  }, [copyMode, getLatestActiveSession]);

  const handleCopyPrompt = useCallback(async () => {
    if (!generatedPrompt) return;
    try {
      await writeClipboard(generatedPrompt);
      setNotice('Đã sao chép prompt hoàn chỉnh. Bây giờ bạn có thể dán vào ChatGPT hoặc AI khác.');
      setShowPromptModal(false);
    } catch (err) {
      setError(`Không thể sao chép prompt: ${err.message}. Bạn vẫn có thể chọn toàn bộ nội dung trong khung để sao chép thủ công.`);
    }
  }, [generatedPrompt]);

  const handleDownloadPrompt = useCallback(() => {
    if (!generatedPrompt) return;
    const base = safeFilename(activeSession?.title || 'lesson-prompt');
    downloadBlob(`${base}-AI-lesson-prompt.txt`, generatedPrompt, 'text/plain;charset=utf-8');
    setNotice('Đã tải prompt tạo bài học dạng TXT.');
  }, [activeSession, generatedPrompt]);

  const handleExport = useCallback((format) => {
    const latestSession = getLatestActiveSession();
    if (!latestSession) return;
    const scope = copyMode;
    const scopeSuffix = scope === 'english' ? '-EN' : scope === 'vietnamese' ? '-VI' : '-EN-VI';
    const base = `${safeFilename(latestSession.title)}${scopeSuffix}`;
    let content;
    let mime;
    if (format === 'json') {
      const payload = {
        title: latestSession.title,
        createdAt: latestSession.createdAt,
        updatedAt: latestSession.updatedAt,
        captureMode: latestSession.captureMode,
        exportScope: scope,
      };
      if (scope === 'both' || scope === 'english') payload.englishTranscript = getEnglish(latestSession);
      if (scope === 'both' || scope === 'vietnamese') payload.vietnameseTranscript = getVietnamese(latestSession);
      content = JSON.stringify(payload, null, 2);
      mime = 'application/json;charset=utf-8';
    } else if (format === 'txt') {
      content = buildTranscript(latestSession, scope, 'txt');
      mime = 'text/plain;charset=utf-8';
    } else {
      content = buildTranscript(latestSession, scope, 'markdown');
      mime = 'text/markdown;charset=utf-8';
    }
    downloadBlob(`${base}.${format === 'markdown' ? 'md' : format}`, content, mime);
    setExportMenuOpen(false);
    setNotice(`Đã xuất file ${format.toUpperCase()} với phạm vi ${scope === 'both' ? 'Anh + Việt' : scope === 'english' ? 'chỉ tiếng Anh' : 'chỉ tiếng Việt'}.`);
  }, [copyMode, getLatestActiveSession]);

  const removeCurrentSession = useCallback(async () => {
    if (!activeSession || isListening || isPaused || isConnecting) return;
    const confirmed = window.confirm(`Xóa transcript “${activeSession.title}” khỏi trình duyệt này?`);
    if (!confirmed) return;
    await deleteSession(activeSession.id);
    const remaining = sessions.filter((item) => item.id !== activeSession.id);
    setSessions(remaining);
    const next = remaining[0] || null;
    setActiveSessionId(next?.id || null);
    activeSessionIdRef.current = next?.id || null;
    englishRef.current = getEnglish(next);
    vietnameseRef.current = getVietnamese(next);
    setEnglishText(englishRef.current);
    setVietnameseText(vietnameseRef.current);
    setNotice('Đã xóa buổi học.');
  }, [activeSession, isConnecting, isListening, isPaused, sessions]);

  const filteredSessions = sessions.filter((session) => session.title.toLowerCase().includes(search.toLowerCase()));
  const wordCount = getEnglish(activeSession).trim().split(/\s+/).filter(Boolean).length;
  const hasTranscript = Boolean(englishText.trim() || vietnameseText.trim() || activeSession?.entries?.length);
  const captureActive = isListening || isPaused || isConnecting;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark"><span>EN</span><i>→</i><span>VI</span></div>
          <div><div className="brand-name">lingua<span>flow</span></div><div className="brand-caption">LIVE TRANSLATOR</div></div>
        </div>

        <button className="new-session" onClick={createNewSession} disabled={captureActive}>
          <span className="plus">＋</span> Tạo buổi học mới
        </button>

        <div className="sidebar-section-label">THƯ VIỆN CỦA TÔI</div>
        <div className="search-box"><span>⌕</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tìm buổi học..." /></div>
        <div className="session-list">
          {filteredSessions.length ? filteredSessions.map((session) => (
            <button key={session.id} className={`session-item ${session.id === activeSessionId ? 'selected' : ''}`} onClick={() => selectSession(session.id)} disabled={captureActive && session.id !== activeSessionId}>
              <span className="session-icon">▤</span>
              <span className="session-copy"><strong>{session.title}</strong><small>{new Date(session.createdAt).toLocaleDateString('vi-VN')} · {getEnglish(session).trim().split(/\s+/).filter(Boolean).length} từ</small></span>
              <span className={`session-dot ${session.status === 'listening' ? 'live' : ''}`} />
            </button>
          )) : <div className="empty-sidebar">Chưa có buổi học nào.</div>}
        </div>

        <div className="sidebar-bottom">
          <div className="privacy-card"><span className="privacy-icon">◈</span><div><strong>Lưu trữ riêng tư</strong><p>Transcript lưu trong IndexedDB của trình duyệt này.</p></div></div>
          <div className="sidebar-footer"><span className="avatar">D</span><div><strong>Personal Workspace</strong><small>OpenAI Realtime · MVP</small></div><span className="more">•••</span></div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumb">Workspace <span>/</span> <strong>Live Translator</strong></div>
          <div className="topbar-right"><span className="secure-pill"><i /> Computer Audio + Microphone · Local-first storage</span><button className="help-button" title="Thông tin">?</button></div>
        </header>

        <div className="content-wrap">
          <section className="page-heading">
            <div><div className="eyebrow"><span className="eyebrow-line" /> REAL-TIME INTERPRETATION</div><h1>Hiểu bài giảng, <em>không bỏ lỡ ý.</em></h1><p>Thu âm thanh từ máy tính hoặc micro laptop, nhận transcript tiếng Anh và bản dịch tiếng Việt liên tục.</p></div>
            <div className="language-pair"><div className="language"><span className="flag">🇺🇸</span><div><small>INPUT LANGUAGE</small><strong>English</strong></div></div><div className="pair-arrow">→</div><div className="language"><span className="flag">🇻🇳</span><div><small>OUTPUT LANGUAGE</small><strong>Tiếng Việt</strong></div></div></div>
          </section>

          <section className="control-card">
            <div className="source-mode-picker" aria-label="Chọn nguồn âm thanh">
              <div className="source-mode-label">NGUỒN ÂM THANH</div>
              <div className="source-mode-options">
                <button type="button" className={`source-mode-option ${captureMode === 'computer' ? 'selected' : ''}`} onClick={() => setCaptureMode('computer')} disabled={captureActive}>
                  <span className="source-mode-icon">▣</span><span><strong>Computer Audio</strong><small>Âm thanh tab / máy tính</small></span>
                </button>
                <button type="button" className={`source-mode-option ${captureMode === 'microphone' ? 'selected' : ''}`} onClick={() => setCaptureMode('microphone')} disabled={captureActive}>
                  <span className="source-mode-icon">🎙</span><span><strong>Microphone</strong><small>Micro laptop / giảng trực tiếp</small></span>
                </button>
                <button type="button" className={`source-mode-option ${captureMode === 'both' ? 'selected' : ''}`} onClick={() => setCaptureMode('both')} disabled={captureActive}>
                  <span className="source-mode-icon">⇄</span><span><strong>Cả hai nguồn</strong><small>Trộn máy tính + micro</small></span>
                </button>
              </div>
            </div>
            <div className="control-main">
              <div className={`mic-orbit ${isListening || isConnecting ? 'active' : ''}`}><div className="mic-core">{isConnecting ? '…' : isListening ? '◖' : '▣'}</div><span className="orbit orbit-one"/><span className="orbit orbit-two"/></div>
              <div className="control-text"><div className="live-status"><span className={`status-dot ${isListening ? 'on' : ''}`} />{isConnecting ? 'ĐANG KẾT NỐI' : isListening ? (captureMode === 'microphone' ? 'ĐANG THU MICROPHONE' : captureMode === 'both' ? 'ĐANG THU HAI NGUỒN' : 'ĐANG THU COMPUTER AUDIO') : isPaused ? 'ĐANG TẠM DỪNG' : 'SẴN SÀNG PHIÊN DỊCH'}</div><h2>{isConnecting ? 'Đang kết nối OpenAI Realtime' : isListening ? 'Đang ghi nhận bài giảng' : isPaused ? 'Phiên dịch đang tạm dừng' : (captureMode === 'microphone' ? 'Nghe giảng qua micro laptop' : captureMode === 'both' ? 'Thu âm thanh từ cả hai nguồn' : 'Chia sẻ âm thanh máy tính')}</h2><p>{isListening ? 'Giữ nguồn âm thanh đang chọn hoạt động trong suốt buổi học.' : (captureMode === 'microphone' ? 'Bấm bắt đầu và cho phép Chrome/Edge sử dụng micro laptop.' : captureMode === 'both' ? 'Cho phép chia sẻ tab/màn hình và cấp quyền micro laptop.' : 'Khi Chrome/Edge hỏi, chọn tab có bài giảng và bật “Share tab audio”.')}</p></div>
            </div>
            <div className="control-actions">
              {!captureActive && <button className="primary-button" onClick={startCapture} disabled={apiReady === false}><span>▶</span> Bắt đầu phiên dịch</button>}
              {isConnecting && <button className="danger-button" onClick={() => cleanupCapture('completed')}>Hủy kết nối</button>}
              {isListening && <><button className="secondary-button" onClick={pauseCapture}>Ⅱ Tạm dừng</button><button className="danger-button" onClick={stopCapture}>■ Kết thúc</button></>}
              {isPaused && <><button className="primary-button" onClick={resumeCapture}>▶ Tiếp tục</button><button className="danger-button" onClick={stopCapture}>■ Kết thúc</button></>}
            </div>
            {!captureActive && <div className="source-mode-hint">{captureMode === 'microphone' ? 'Chế độ micro: phù hợp khi thầy/cô giảng trực tiếp trong lớp hoặc ở gần laptop.' : captureMode === 'both' ? 'Chế độ cả hai: dùng khi cần thu đồng thời âm thanh tab và giọng nói trong phòng. Nếu micro nghe lại tiếng từ loa laptop, transcript có thể bị lặp.' : 'Chế độ Computer Audio: phù hợp với bài giảng phát từ tab trình duyệt hoặc âm thanh máy tính.'}</div>}
            <div className="control-meta"><span><span className="meta-icon">◷</span> {formatDuration(elapsed)}</span><span><span className="meta-icon">▤</span> {wordCount} từ tiếng Anh</span><span className="auto-save"><span className="meta-icon">✓</span> Tự động lưu</span></div>
          </section>

          {(error || notice || apiReady === false) && <div className={`notice ${error || apiReady === false ? 'notice-error' : 'notice-success'}`}>
            <span>{error || (apiReady === false ? 'Chưa kết nối được OpenAI backend. Kiểm tra backend/.env và Terminal.' : notice)}</span>
            <button onClick={() => { setError(''); setNotice(''); }}>×</button>
          </div>}
          {apiReady === true && !error && <div className="backend-ready"><span className="green-check">✓</span> OpenAI Realtime API đã được cấu hình · gpt-realtime-translate</div>}

          <section className="translation-grid">
            <div className="transcript-card source-card">
              <div className="card-heading"><div className="card-title"><span className="card-lang-icon source-icon">EN</span><div><h3>Original speech</h3><small>Lời nói gốc · English</small></div></div><span className="capture-label"><i /> {isListening ? 'CAPTURING' : 'SOURCE'}</span></div>
              <div className="transcript-body">
                {englishText ? <div className="transcript-entry transcript-full"><span className="entry-time">LIVE TRANSCRIPT</span><p>{englishText}{isListening && <span className="typing-cursor" />}</p></div> : <div className="empty-transcript"><div className="empty-wave">⌁</div><strong>Chưa có nội dung</strong><p>Transcript tiếng Anh từ nguồn âm thanh đã chọn sẽ hiển thị tại đây.</p></div>}
              </div>
              <div className="card-footer"><span>{wordCount} từ đã nhận diện</span><span>OpenAI GPT-Live-Transcribe</span></div>
            </div>

            <div className="transcript-card translated-card">
              <div className="card-heading"><div className="card-title"><span className="card-lang-icon target-icon">VI</span><div><h3>Vietnamese translation</h3><small>Bản dịch · Tiếng Việt</small></div></div><span className="translated-label">✦ OPENAI REALTIME</span></div>
              <div className="transcript-body">
                {vietnameseText ? <div className="transcript-entry transcript-full"><span className="entry-time">LIVE TRANSLATION</span><p>{vietnameseText}{isListening && <span className="typing-cursor" />}</p></div> : <div className="empty-transcript"><div className="empty-translate">文</div><strong>Bản dịch sẽ xuất hiện tại đây</strong><p>OpenAI sẽ dịch âm thanh tiếng Anh sang tiếng Việt liên tục.</p></div>}
              </div>
              <div className="card-footer"><span>{vietnameseText.trim().split(/\s+/).filter(Boolean).length} từ tiếng Việt</span><span>English → Vietnamese</span></div>
            </div>
          </section>

          <section className="audio-option-row">
            <label><input type="checkbox" checked={playTranslation} onChange={(event) => setPlayTranslation(event.target.checked)} /> Phát giọng dịch tiếng Việt</label>
            <span>Phụ đề vẫn hoạt động khi tắt âm thanh dịch.</span>
          </section>

          <section className="archive-card">
            <div className="archive-heading"><div><div className="archive-title-row"><span className="archive-icon">▤</span><h3>Transcript archive</h3><span className="count-badge">{wordCount} từ</span></div><p>Lưu bản gốc tiếng Anh và bản dịch tiếng Việt để tạo bài học bằng AI.</p></div><div className="archive-actions"><select value={copyMode} onChange={(event) => setCopyMode(event.target.value)} aria-label="Phạm vi nội dung sao chép và xuất"><option value="both">Xuất / sao chép: Anh + Việt</option><option value="english">Xuất / sao chép: Chỉ tiếng Anh</option><option value="vietnamese">Xuất / sao chép: Chỉ tiếng Việt</option></select><button className="outline-button" onClick={handleCopy} disabled={!hasTranscript}>▣ Sao chép</button><button className="outline-button ai-copy-button" onClick={handleCopyForAI} disabled={!hasTranscript}>✦ Tạo prompt bài học</button><div className="export-menu" ref={exportMenuRef}><button type="button" className="export-button" aria-expanded={exportMenuOpen} onClick={() => setExportMenuOpen((open) => !open)} disabled={!hasTranscript}>↓ Xuất file ▾</button>{exportMenuOpen && <div className="export-options open"><button type="button" onClick={() => handleExport('markdown')}>Markdown (.md)</button><button type="button" onClick={() => handleExport('txt')}>Text (.txt)</button><button type="button" onClick={() => handleExport('json')}>JSON (.json)</button></div>}</div></div></div>
            <div className="archive-divider" />
            <div className="archive-session"><div><small>BUỔI HỌC HIỆN TẠI</small><strong>{activeSession?.title || 'Chưa chọn buổi học'}</strong></div><div className="archive-session-meta"><span>{activeSession ? new Date(activeSession.createdAt).toLocaleString('vi-VN') : '—'}</span><button className="text-danger" onClick={removeCurrentSession} disabled={!activeSession || captureActive}>Xóa buổi học</button></div></div>
          </section>

          <footer className="page-footer"><span>LINGUAFLOW · PERSONAL LEARNING TOOL</span><span>OpenAI Realtime <b>✦</b></span></footer>
        </div>
      </main>
      {showPromptModal && (
        <div className="prompt-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowPromptModal(false); }}>
          <section className="prompt-modal" role="dialog" aria-modal="true" aria-labelledby="prompt-modal-title">
            <div className="prompt-modal-heading">
              <div><span className="prompt-modal-kicker">AI LEARNING WORKFLOW</span><h2 id="prompt-modal-title">Prompt tạo bài học</h2><p>Đã đính kèm transcript theo phạm vi bạn chọn: {copyMode === 'both' ? 'Tiếng Anh + Tiếng Việt' : copyMode === 'english' ? 'Chỉ tiếng Anh' : 'Chỉ tiếng Việt'}.</p></div>
              <button type="button" className="prompt-close" onClick={() => setShowPromptModal(false)} aria-label="Đóng">×</button>
            </div>
            <textarea className="prompt-preview" readOnly value={generatedPrompt} onFocus={(event) => event.currentTarget.select()} />
            <div className="prompt-modal-actions">
              <button type="button" className="secondary-button" onClick={handleDownloadPrompt}>↓ Tải prompt .txt</button>
              <button type="button" className="outline-button" onClick={() => { const area = document.querySelector('.prompt-preview'); area?.focus(); area?.select(); }}>Chọn toàn bộ</button>
              <button type="button" className="primary-button" onClick={handleCopyPrompt}>▣ Sao chép prompt</button>
            </div>
          </section>
        </div>
      )}
      <audio ref={remoteAudioRef} autoPlay playsInline muted={!playTranslation} className="hidden-audio" />
    </div>
  );
}
