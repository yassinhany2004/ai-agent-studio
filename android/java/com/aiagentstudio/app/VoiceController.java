package com.aiagentstudio.app;

import android.content.Context;
import android.content.Intent;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.util.ArrayList;
import java.util.Locale;

/**
 * Native voice loop for the companion app: listen in Arabic, hand the words to
 * the chat, speak the answer, and stop speaking the moment the user talks over it.
 *
 * Why it is built this way:
 *  - The recogniser is Android's own (free, on-device or Google's service,
 *    depending on the phone) with partial results, so the transcript appears
 *    while the user is still talking.
 *  - Speech is TextToSpeech with an Egyptian Arabic locale when the phone has
 *    the voice data; when it does not, the UI says so instead of staying silent.
 *  - Barge-in cannot rely on the recogniser, because the recogniser is stopped
 *    while the app talks (otherwise it transcribes the app's own voice). Instead
 *    a second audio source, VOICE_COMMUNICATION, which has hardware echo
 *    cancellation, watches the room for real speech energy. That is what cuts
 *    playback in a few dozen milliseconds.
 */
public class VoiceController implements RecognitionListener {

    public interface Listener {
        /** state: idle | listening | thinking | speaking */
        void onState(String state);

        void onPartial(String text);

        void onFinal(String text);

        void onError(String message);

        void onSpeakDone();
    }

    private static final String LANG_TAG = "ar-EG";
    /** Speech energy above this RMS (of 32767) counts as the user talking. */
    private static final int BARGE_RMS = 2600;
    private static final int BARGE_FRAMES = 3;
    /** Ignore the first moments of playback so the start transient cannot trigger it. */
    private static final long BARGE_GRACE_MS = 550;

    private final Context context;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());

    private SpeechRecognizer recognizer;
    private TextToSpeech tts;
    private boolean ttsReady;
    private boolean ttsArabic;
    private boolean handsFree;
    private boolean speaking;
    private boolean listening;
    private boolean monitoring;
    private Thread monitorThread;
    private volatile boolean monitorStop = true;

    public VoiceController(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
        initTts();
    }

    /* ------------------------------------------------------------------ */
    /* Text to speech                                                      */
    /* ------------------------------------------------------------------ */

    private void initTts() {
        tts = new TextToSpeech(context, new TextToSpeech.OnInitListener() {
            @Override
            public void onInit(int status) {
                if (status != TextToSpeech.SUCCESS || tts == null) {
                    ttsReady = false;
                    listener.onError("صوت الرد مش متاح على الجهاز");
                    return;
                }
                int result = tts.setLanguage(new Locale("ar", "EG"));
                ttsArabic = result != TextToSpeech.LANG_MISSING_DATA && result != TextToSpeech.LANG_NOT_SUPPORTED;
                if (!ttsArabic) {
                    result = tts.setLanguage(new Locale("ar"));
                    ttsArabic = result != TextToSpeech.LANG_MISSING_DATA && result != TextToSpeech.LANG_NOT_SUPPORTED;
                }
                tts.setSpeechRate(1.02f);
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override
                    public void onStart(String utteranceId) {
                        // nothing to do: the state already says speaking
                    }

                    @Override
                    public void onDone(String utteranceId) {
                        finishSpeaking();
                    }

                    @Override
                    public void onError(String utteranceId) {
                        finishSpeaking();
                    }
                });
                ttsReady = true;
                if (!ttsArabic) listener.onError("مفيش صوت عربي على الجهاز — نزّل بيانات الصوت من إعدادات أندرويد");
            }
        });
    }

    public boolean hasArabicVoice() {
        return ttsReady && ttsArabic;
    }

    public void speak(String text) {
        final String clean = cleanForSpeech(text);
        if (clean.isEmpty()) return;
        if (!ttsReady || tts == null) {
            listener.onError("صوت الرد مش متاح على الجهاز");
            return;
        }
        // Talking: stop listening so the recogniser does not hear the app.
        stopListening();
        speaking = true;
        listener.onState("speaking");
        startBargeMonitor();
        tts.speak(clean, TextToSpeech.QUEUE_FLUSH, null, "aias-voice");
    }

    public void stopSpeaking() {
        if (!speaking) return;
        if (tts != null) tts.stop();
        finishSpeaking();
    }

    private void finishSpeaking() {
        if (!speaking) return;
        speaking = false;
        stopBargeMonitor();
        main.post(new Runnable() {
            @Override
            public void run() {
                listener.onSpeakDone();
                if (handsFree) startListening(true);
                else listener.onState("idle");
            }
        });
    }

    public boolean isSpeaking() {
        return speaking;
    }

    private static String cleanForSpeech(String text) {
        if (text == null) return "";
        String out = text
                .replaceAll("```[\\s\\S]*?```", " ")
                .replaceAll("`([^`]*)`", "$1")
                .replaceAll("!\\[[^\\]]*\\]\\([^)]*\\)", " ")
                .replaceAll("\\[([^\\]]*)\\]\\([^)]*\\)", "$1")
                .replaceAll("https?://\\S+", " ")
                .replaceAll("[*_#>|]+", " ")
                .replaceAll("\\s+", " ")
                .trim();
        if (out.length() > 700) out = out.substring(0, 700) + "…";
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* Listening                                                           */
    /* ------------------------------------------------------------------ */

    public void startListening(boolean continuous) {
        if (speaking) stopSpeaking();
        handsFree = continuous;
        if (!SpeechRecognizer.isRecognitionAvailable(context)) {
            listener.onError("التعرّف على الكلام مش متاح على الجهاز — نزّل Google app أو استخدم الكتابة");
            listener.onState("idle");
            return;
        }
        stopListening();
        recognizer = SpeechRecognizer.createSpeechRecognizer(context);
        recognizer.setRecognitionListener(this);
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, LANG_TAG);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, LANG_TAG);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.getPackageName());
        listening = true;
        listener.onState("listening");
        try {
            recognizer.startListening(intent);
        } catch (SecurityException e) {
            listening = false;
            listener.onError("محتاج إذن المايك");
            listener.onState("idle");
        }
    }

    public void stopListening() {
        listening = false;
        if (recognizer != null) {
            try {
                recognizer.cancel();
            } catch (RuntimeException ignored) {
                // recogniser already gone
            }
            recognizer.destroy();
            recognizer = null;
        }
    }

    public void toggleHandsFree() {
        if (handsFree) {
            handsFree = false;
            stopListening();
            listener.onState("idle");
        } else {
            startListening(true);
        }
    }

    public boolean isHandsFree() {
        return handsFree;
    }

    /* ------------------------------------------------------------------ */
    /* RecognitionListener                                                 */
    /* ------------------------------------------------------------------ */

    @Override
    public void onReadyForSpeech(Bundle params) {
        listener.onState("listening");
    }

    @Override
    public void onBeginningOfSpeech() {
        listener.onState("listening");
    }

    @Override
    public void onRmsChanged(float rmsdB) {
        // The energy monitor handles barge-in; nothing to do here.
    }

    @Override
    public void onBufferReceived(byte[] buffer) {
    }

    @Override
    public void onEndOfSpeech() {
        if (!handsFree) listener.onState("thinking");
    }

    @Override
    public void onError(int error) {
        listening = false;
        String message;
        switch (error) {
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                message = null;
                break;
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                message = "محتاج إذن المايك";
                break;
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                message = "التعرّف محتاج إنترنت";
                break;
            default:
                message = "تعذّر السمع، جرّب تاني";
        }
        if (message != null) listener.onError(message);
        if (handsFree && !speaking) {
            main.postDelayed(new Runnable() {
                @Override
                public void run() {
                    if (handsFree && !speaking) startListening(true);
                }
            }, 500);
        } else {
            listener.onState("idle");
        }
    }

    @Override
    public void onResults(Bundle results) {
        ArrayList<String> matches = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        String text = matches != null && !matches.isEmpty() ? matches.get(0) : "";
        listening = false;
        if (text != null && text.trim().length() > 0) {
            listener.onFinal(text.trim());
        }
        if (handsFree && !speaking) {
            main.postDelayed(new Runnable() {
                @Override
                public void run() {
                    if (handsFree && !speaking) startListening(true);
                }
            }, 250);
        }
    }

    @Override
    public void onPartialResults(Bundle partialResults) {
        ArrayList<String> matches = partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches != null && !matches.isEmpty()) {
            String text = matches.get(0);
            if (text != null && text.trim().length() > 0) listener.onPartial(text.trim());
        }
    }

    @Override
    public void onEvent(int eventType, Bundle params) {
    }

    /* ------------------------------------------------------------------ */
    /* Barge-in: real speech energy while the app is talking               */
    /* ------------------------------------------------------------------ */

    private void startBargeMonitor() {
        if (monitoring) return;
        monitoring = true;
        monitorStop = false;
        monitorThread = new Thread(new Runnable() {
            @Override
            public void run() {
                AudioRecord record = null;
                try {
                    int min = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                    int bufferSize = Math.max(min, 3200);
                    record = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, 16000,
                            AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufferSize);
                    if (record.getState() != AudioRecord.STATE_INITIALIZED) return;
                    record.startRecording();
                    short[] frame = new short[1024];
                    long startedAt = System.currentTimeMillis();
                    int hot = 0;
                    while (!monitorStop) {
                        int read = record.read(frame, 0, frame.length);
                        if (read <= 0) continue;
                        if (System.currentTimeMillis() - startedAt < BARGE_GRACE_MS) continue;
                        long sum = 0;
                        for (int i = 0; i < read; i++) sum += (long) frame[i] * frame[i];
                        double rms = Math.sqrt((double) sum / read);
                        if (rms > BARGE_RMS) hot++;
                        else hot = Math.max(0, hot - 1);
                        if (hot >= BARGE_FRAMES) {
                            hot = 0;
                            main.post(new Runnable() {
                                @Override
                                public void run() {
                                    if (!speaking) return;
                                    // Interrupted: stop the audio and listen right away.
                                    stopSpeaking();
                                    startListening(handsFree);
                                }
                            });
                            break;
                        }
                    }
                } catch (RuntimeException ignored) {
                    // no microphone permission or the source is busy: the
                    // recogniser path still works, only barge-in is lost
                } finally {
                    if (record != null) {
                        try {
                            record.stop();
                        } catch (RuntimeException ignored) {
                        }
                        record.release();
                    }
                    monitoring = false;
                }
            }
        }, "aias-barge");
        monitorThread.start();
    }

    private void stopBargeMonitor() {
        monitorStop = true;
        monitorThread = null;
    }

    public void shutdown() {
        stopBargeMonitor();
        stopListening();
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
    }
}
