// Plays timer sounds on request from the background worker.
const AUDIO_FOR = {
    play_clock: 'audio-clock',
    stop_clock: 'audio-clock',
    play_pre_end: 'audio-pre-end',
    play_chime: 'audio-chime'
};

chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.target !== 'offscreen') return;
    const audio = document.getElementById(AUDIO_FOR[msg.action]);
    if (!audio) return;
    if (msg.action === 'stop_clock') {
        audio.pause();
        audio.currentTime = 0;
    } else {
        audio.currentTime = 0;
        audio.play().catch(console.error);
    }
});
