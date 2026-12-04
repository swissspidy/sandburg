//! A wasip1 program for the runtime's tests (test/runtime/wasi.test.ts); build.sh builds program.wasm.
//!   args <code>   prints its arguments, $GREETING and the file names in /app, exits with <code>
//!   cat           copies stdin to stdout until stdin ends, then prints "stdin ended"
//!   serve         answers HTTP on the listening socket in $SANDBURG_LISTEN_FD (port $SANDBURG_LISTEN_PORT)
use std::io::{BufRead, BufReader, Read, Seek, Write};
use std::net::TcpListener;
use std::os::wasi::io::FromRawFd;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("args") => {
            println!("args {:?}", &args[2..]);
            println!("greeting {}", std::env::var("GREETING").unwrap_or_default());
            let mut names: Vec<String> = std::fs::read_dir("/app").unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            names.sort();
            println!("files {:?}", names);
            eprintln!("to stderr");
            std::process::exit(args.get(2).and_then(|c| c.parse().ok()).unwrap_or(0));
        }
        Some("cat") => {
            let mut input = String::new();
            std::io::stdin().read_to_string(&mut input).unwrap();
            print!("{input}");
            println!("stdin ended");
        }
        Some("serve") => {
            let fd: i32 = std::env::var("SANDBURG_LISTEN_FD").unwrap().parse().unwrap();
            let listener = unsafe { TcpListener::from_raw_fd(fd) };
            // The socket starts out non-blocking: accept here waits.
            listener.set_nonblocking(false).unwrap();
            // A file opened while the socket is open (the program itself) gets an fd of its own: WASI
            // hands out the lowest free one.
            let mut held = std::fs::File::open(&args[0]).unwrap();
            println!("serving on {}", std::env::var("SANDBURG_LISTEN_PORT").unwrap());
            for stream in listener.incoming() {
                let mut magic = [0u8; 4];
                held.rewind().unwrap();
                held.read_exact(&mut magic).unwrap();
                let held = if &magic == b"\0asm" { "wasm" } else { "other" };
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    if header == "\r\n" || header.is_empty() { break; }
                    if let Some(v) = header.to_ascii_lowercase().strip_prefix("content-length:") { length = v.trim().parse().unwrap(); }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                drop(reader);
                let text = format!("{} {}", line.trim(), String::from_utf8_lossy(&body));
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-From: wasi\r\nX-Held: {held}\r\nContent-Length: {}\r\n\r\n{}", text.len(), text).unwrap();
            }
        }
        _ => {
            eprintln!("usage: program args|cat|serve");
            std::process::exit(2);
        }
    }
}
