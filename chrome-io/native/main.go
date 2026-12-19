package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sync"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

const maxPayload = 256 * 1024 * 1024
const chunkSize = 384 * 1024
const maxNativeFrame = 1024 * 1024

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type envelope struct {
	ClientID string          `json:"clientId"`
	Payload  json.RawMessage `json:"payload"`
}

type chunk struct {
	Chunk string `json:"chunk"`
	Final bool   `json:"final"`
}

type client struct {
	conn  net.Conn
	mu    sync.Mutex
	queue []json.RawMessage
	ready chan struct{}
	done  chan struct{}
}

type host struct {
	output  io.Writer
	writeMu sync.Mutex
	mu      sync.Mutex
	clients map[string]*client
	stop    chan struct{}
	once    sync.Once
}

func _readFrame(reader io.Reader, limit uint32) ([]byte, error) {
	var size uint32
	if err := binary.Read(reader, binary.LittleEndian, &size); err != nil {
		return nil, err
	}
	if size == 0 || size > limit {
		return nil, fmt.Errorf("invalid frame size %d", size)
	}
	data := make([]byte, size)
	_, err := io.ReadFull(reader, data)
	return data, err
}

func _writeFrame(writer io.Writer, data []byte) error {
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(data)))
	for _, part := range [][]byte{header[:], data} {
		for len(part) > 0 {
			n, err := writer.Write(part)
			if err != nil {
				return err
			}
			if n == 0 {
				return io.ErrShortWrite
			}
			part = part[n:]
		}
	}
	return nil
}

func _uuid() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	s := hex.EncodeToString(b[:])
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:], nil
}

func _object(data []byte) bool {
	data = bytes.TrimSpace(data)
	return len(data) > 0 && data[0] == '{' && json.Valid(data)
}

func (h *host) send(id string, payload json.RawMessage) error {
	data, err := json.Marshal(envelope{ClientID: id, Payload: payload})
	if err != nil {
		return err
	}
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	for len(data) > 0 {
		n := min(len(data), chunkSize)
		frame, err := json.Marshal(struct {
			Chunk []byte `json:"chunk"`
			Final bool   `json:"final"`
		}{Chunk: data[:n], Final: n == len(data)})
		if err != nil {
			return err
		}
		if err := _writeFrame(h.output, frame); err != nil {
			return err
		}
		data = data[n:]
	}
	return nil
}

func (h *host) shutdown() {
	h.once.Do(func() {
		close(h.stop)
		h.mu.Lock()
		defer h.mu.Unlock()
		for _, c := range h.clients {
			c.conn.Close()
		}
	})
}

func (h *host) serveClient(conn net.Conn) {
	id, err := _uuid()
	if err != nil {
		conn.Close()
		return
	}
	c := &client{conn: conn, ready: make(chan struct{}, 1), done: make(chan struct{})}
	h.mu.Lock()
	select {
	case <-h.stop:
		h.mu.Unlock()
		conn.Close()
		return
	default:
	}
	h.clients[id] = c
	h.mu.Unlock()
	go func() {
		for {
			select {
			case <-c.ready:
				for {
					c.mu.Lock()
					if len(c.queue) == 0 {
						c.mu.Unlock()
						break
					}
					payload := c.queue[0]
					c.queue[0] = nil
					c.queue = c.queue[1:]
					c.mu.Unlock()
					if err := _writeFrame(conn, payload); err != nil {
						conn.Close()
						return
					}
				}
			case <-h.stop:
				return
			case <-c.done:
				return
			}
		}
	}()
	defer func() {
		h.mu.Lock()
		delete(h.clients, id)
		h.mu.Unlock()
		close(c.done)
		conn.Close()
		select {
		case <-h.stop:
		default:
			if err := h.send(id, json.RawMessage(`{"event":"disconnect"}`)); err != nil {
				h.shutdown()
			}
		}
	}()
	for {
		payload, err := _readFrame(conn, maxPayload)
		if err != nil || !_object(payload) {
			return
		}
		if err := h.send(id, payload); err != nil {
			h.shutdown()
			return
		}
	}
}

func (h *host) receive(reader io.Reader) error {
	var assembled []byte
	for {
		frame, err := _readFrame(reader, maxNativeFrame)
		if err != nil {
			return err
		}
		var part chunk
		if err := json.Unmarshal(frame, &part); err != nil {
			return err
		}
		decoded, err := base64.StdEncoding.DecodeString(part.Chunk)
		if err != nil || len(decoded) > chunkSize || len(assembled)+len(decoded) > maxPayload+4096 {
			return errors.New("invalid native chunk")
		}
		if len(assembled) == 0 {
			assembled = decoded
		} else {
			assembled = append(assembled, decoded...)
		}
		if !part.Final {
			continue
		}
		var message envelope
		if err := json.Unmarshal(assembled, &message); err != nil {
			return errors.New("invalid native envelope")
		}
		payload := bytes.TrimSpace(message.Payload)
		if message.ClientID == "" || len(message.Payload) > maxPayload || len(payload) == 0 || payload[0] != '{' {
			return errors.New("invalid native envelope")
		}
		assembled = nil
		h.mu.Lock()
		c := h.clients[message.ClientID]
		h.mu.Unlock()
		if c != nil {
			c.mu.Lock()
			c.queue = append(c.queue, message.Payload)
			c.mu.Unlock()
			select {
			case c.ready <- struct{}{}:
			default:
			}
		}
	}
}

func _withDiscoveryLock(profile string, action func() error) error {
	name, err := windows.UTF16PtrFromString(`Local\chrome-io-discovery-` + profile)
	if err != nil {
		return err
	}
	mutex, err := windows.CreateMutex(nil, false, name)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(mutex)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	result, err := windows.WaitForSingleObject(mutex, windows.INFINITE)
	if err != nil || (result != windows.WAIT_OBJECT_0 && result != windows.WAIT_ABANDONED) {
		return fmt.Errorf("discovery mutex: %v (%d)", err, result)
	}
	defer windows.ReleaseMutex(mutex)
	return action()
}

func _run() error {
	first, err := _readFrame(os.Stdin, maxNativeFrame)
	if err != nil {
		return err
	}
	var hello struct {
		ProfileID string `json:"profileId"`
	}
	if err := json.Unmarshal(first, &hello); err != nil || !uuidPattern.MatchString(hello.ProfileID) {
		return errors.New("invalid profile ID")
	}
	id, err := _uuid()
	if err != nil {
		return err
	}
	pipe := `\\.\pipe\chrome-io-` + id
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	listener, err := winio.ListenPipe(pipe, &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;" + user.User.Sid.String() + ")"})
	if err != nil {
		return err
	}
	defer listener.Close()
	dir := filepath.Join(os.Getenv("LOCALAPPDATA"), "chrome-io", "hosts")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	path := filepath.Join(dir, hello.ProfileID+".json")
	discovery, err := json.Marshal(struct {
		ProfileID string `json:"profileId"`
		Pipe      string `json:"pipe"`
	}{hello.ProfileID, pipe})
	if err != nil {
		return err
	}
	if err := _withDiscoveryLock(hello.ProfileID, func() error {
		tmp := path + "." + id + ".tmp"
		if err := os.WriteFile(tmp, discovery, 0600); err != nil {
			return err
		}
		if err := os.Rename(tmp, path); err != nil {
			os.Remove(tmp)
			return err
		}
		return nil
	}); err != nil {
		return err
	}
	defer _withDiscoveryLock(hello.ProfileID, func() error {
		current, err := os.ReadFile(path)
		if err == nil && bytes.Equal(current, discovery) {
			return os.Remove(path)
		}
		return err
	})
	h := &host{output: os.Stdout, clients: make(map[string]*client), stop: make(chan struct{})}
	go func() { <-h.stop; listener.Close(); os.Stdin.Close() }()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				h.shutdown()
				return
			}
			go h.serveClient(conn)
		}
	}()
	err = h.receive(os.Stdin)
	h.shutdown()
	return err
}

func main() {
	if err := _run(); err != nil && !errors.Is(err, io.EOF) {
		fmt.Fprintln(os.Stderr, err)
	}
}
