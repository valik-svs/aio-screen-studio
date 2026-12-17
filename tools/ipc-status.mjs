import net from "node:net";

// Read-only INFO probe. Does not open the LCD port, request telemetry or send frames.
const socket = net.createConnection({ host: "127.0.0.1", port: 8848 });
let received = Buffer.alloc(0);
let completed = false;
const deadline = setTimeout(() => fail("Daemon response timed out"), 5000);

function fail(message) {
  if (completed) return;
  completed = true;
  clearTimeout(deadline);
  console.error(message);
  process.exitCode = 1;
  socket.destroy();
}

socket.on("connect", () => socket.write(Buffer.from([0x5a, 0xa5, 3, 0, 0, 0, 0, 0])));
socket.on("error", (error) => fail(error.message));
socket.on("end", () => { if (!completed) fail("Unexpected EOF"); });
socket.on("data", (chunk) => {
  received = Buffer.concat([received, chunk]);
  if (received.length < 8) return;
  if (received[0] !== 0x5a || received[1] !== 0xa5 || received[2] !== 0x81) {
    fail("Invalid daemon response header");
    return;
  }
  const length = received.readUInt32LE(4);
  if (length > 65536) { fail("Unexpected INFO response size"); return; }
  if (received.length < 8 + length) return;
  try {
    const response = JSON.parse(received.subarray(8, 8 + length).toString("utf8"));
    console.log(JSON.stringify(response, null, 2));
    if (response.ok !== true) process.exitCode = 1;
    completed = true;
    clearTimeout(deadline);
    socket.end();
  } catch (error) { fail(error.message); }
});
