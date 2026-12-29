/**
 * Zero-dependency OS-native audio player helper scripts controlled over stdin/stdout NDJSON.
 * Both scripts terminate automatically on stdin EOF to prevent orphan processes.
 */

export const MACOS_AVFOUNDATION_JXA_SCRIPT = `
ObjC.import("Foundation");
ObjC.import("AVFoundation");
ObjC.import("stdlib");

const AVPlayer = $.NSClassFromString("AVPlayer");
const AVPlayerItem = $.NSClassFromString("AVPlayerItem");
const player = AVPlayer.alloc.init;
player.volume = 0.7;

function isNilObj(v) {
  if (!v) return true;
  try { return typeof v.isNil === "function" && Boolean(v.isNil()); } catch (e) { return false; }
}

function emit(obj) {
  try {
    const line = JSON.stringify(obj) + "\\n";
    const data = $(line).dataUsingEncoding($.NSUTF8StringEncoding);
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
  } catch (e) {}
}

let buf = "";
let running = true;
let activePlay = false;
let lastState = "";

function clampVol(v) {
  const n = Number(v);
  if (!isFinite(n)) return 0.7;
  return Math.max(0, Math.min(1, n));
}

function handleCmd(line) {
  let cmd;
  try { cmd = JSON.parse(line); } catch (e) { return; }
  if (!cmd || typeof cmd.op !== "string") return;
  if (cmd.op === "play" && typeof cmd.url === "string") {
    const url = $.NSURL.URLWithString(cmd.url);
    if (isNilObj(url) || isNilObj(url.scheme)) {
      emit({ type: "state", status: "error", error: "Invalid audio URL." });
      return;
    }
    const item = AVPlayerItem.playerItemWithURL(url);
    player.replaceCurrentItemWithPlayerItem(item);
    player.volume = clampVol(cmd.volume);
    activePlay = true;
    lastState = "";
    player.play;
    emit({ type: "state", status: "buffering" });
  } else if (cmd.op === "pause") {
    player.pause;
    if (activePlay) emit({ type: "state", status: "paused" });
  } else if (cmd.op === "resume") {
    if (activePlay) {
      player.play;
      emit({ type: "state", status: "playing" });
    }
  } else if (cmd.op === "volume") {
    player.volume = clampVol(cmd.volume);
  } else if (cmd.op === "stop") {
    activePlay = false;
    lastState = "";
    player.pause;
    player.replaceCurrentItemWithPlayerItem($());
    emit({ type: "state", status: "stopped" });
  } else if (cmd.op === "quit") {
    activePlay = false;
    player.pause;
    player.replaceCurrentItemWithPlayerItem($());
    running = false;
  }
}

ObjC.registerSubclass({
  name: "TeaFmStdinReader",
  methods: {
    "onData:": {
      types: ["void", ["id"]],
      implementation: function(note) {
        const userInfo = note.userInfo;
        const data = userInfo.objectForKey($.NSFileHandleNotificationDataItem);
        if (isNilObj(data) || Number(data.length) === 0) {
          activePlay = false;
          player.pause;
          running = false;
          return;
        }
        const str = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
        if (!isNilObj(str)) {
          buf += ObjC.unwrap(str);
          let idx;
          while ((idx = buf.indexOf("\\n")) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) handleCmd(line);
          }
        }
        if (running) note.object.readInBackgroundAndNotify;
      }
    }
  }
});

const reader = $.TeaFmStdinReader.alloc.init;
const stdin = $.NSFileHandle.fileHandleWithStandardInput;
$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
  reader,
  "onData:",
  $.NSFileHandleReadCompletionNotification,
  stdin
);
stdin.readInBackgroundAndNotify;

emit({ type: "ready" });
const runLoop = $.NSRunLoop.currentRunLoop;

while (running) {
  if (activePlay) {
    const item = player.currentItem;
    if (!isNilObj(item)) {
      const st = Number(item.status);
      const tcs = Number(player.timeControlStatus);
      const key = st + ":" + tcs;
      if (key !== lastState) {
        lastState = key;
        if (st === 2) {
          const err = !isNilObj(item.error) ? ObjC.unwrap(item.error.localizedDescription) : "Playback failed.";
          emit({ type: "state", status: "error", error: err });
        } else if (st === 1 && tcs === 2) {
          emit({ type: "state", status: "playing" });
        } else if (tcs === 1) {
          emit({ type: "state", status: "buffering" });
        } else if (st === 1 && tcs === 0) {
          emit({ type: "state", status: "paused" });
        }
      }
    }
  }
  runLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.15));
}
$.exit(0);
`;

export const WINDOWS_POWERSHELL_PLAYER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
$player = New-Object System.Windows.Media.MediaPlayer
$player.Volume = 0.7
function Emit-State([string]$status, [string]$err = $null) {
  $obj = @{ type = 'state'; status = $status }
  if ($err) { $obj.error = $err }
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}
$player.add_MediaFailed({
  param($sender, $eventArgs)
  $msg = if ($eventArgs.ErrorException) { [string]$eventArgs.ErrorException.Message } else { 'Playback failed.' }
  Emit-State 'error' $msg
})
[Console]::Out.WriteLine('{"type":"ready"}')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $trimmed = $line.Trim()
  if (-not $trimmed) { continue }
  try { $cmd = $trimmed | ConvertFrom-Json } catch { continue }
  if ($cmd.op -eq 'play' -and $cmd.url) {
    try {
      $player.Stop()
      $player.Open([Uri]$cmd.url)
      $v = [double]$cmd.volume
      if ($v -lt 0) { $v = 0 } elseif ($v -gt 1) { $v = 1 }
      $player.Volume = $v
      $player.Play()
      Emit-State 'playing'
    } catch {
      Emit-State 'error' ([string]$_.Exception.Message)
    }
  } elseif ($cmd.op -eq 'pause') {
    $player.Pause()
    Emit-State 'paused'
  } elseif ($cmd.op -eq 'resume') {
    $player.Play()
    Emit-State 'playing'
  } elseif ($cmd.op -eq 'volume') {
    $v = [double]$cmd.volume
    if ($v -lt 0) { $v = 0 } elseif ($v -gt 1) { $v = 1 }
    $player.Volume = $v
  } elseif ($cmd.op -eq 'stop') {
    $player.Stop()
    Emit-State 'stopped'
  } elseif ($cmd.op -eq 'quit') {
    $player.Stop()
    $player.Close()
    break
  }
}
`;
