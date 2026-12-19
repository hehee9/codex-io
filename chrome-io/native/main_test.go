package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"testing"
)

func TestFramesAndChunks(t *testing.T) {
	var output bytes.Buffer
	h := &host{output: &output}
	payload := json.RawMessage(`{"value":"` + strings.Repeat("x", chunkSize+1) + `"}`)
	if err := h.send("client", payload); err != nil {
		t.Fatal(err)
	}
	var data []byte
	count := 0
	for output.Len() > 0 {
		frame, err := _readFrame(&output, maxNativeFrame)
		if err != nil {
			t.Fatal(err)
		}
		var part chunk
		if err := json.Unmarshal(frame, &part); err != nil {
			t.Fatal(err)
		}
		decoded, err := base64.StdEncoding.DecodeString(part.Chunk)
		if err != nil || len(decoded) > chunkSize {
			t.Fatalf("bad chunk: %v", err)
		}
		data = append(data, decoded...)
		count++
		if part.Final != (output.Len() == 0) {
			t.Fatal("invalid final flag")
		}
	}
	var message envelope
	if err := json.Unmarshal(data, &message); err != nil {
		t.Fatal(err)
	}
	if count != 2 || message.ClientID != "client" || !bytes.Equal(message.Payload, payload) {
		t.Fatal("wrong envelope")
	}
}

func TestRouteOnlyMatchingClient(t *testing.T) {
	a := &client{ready: make(chan struct{}, 1)}
	b := &client{ready: make(chan struct{}, 1)}
	h := &host{clients: map[string]*client{"a": a, "b": b}}
	var input bytes.Buffer
	for _, message := range []envelope{{"b", json.RawMessage(`{"event":"message"}`)}, {"missing", json.RawMessage(`{"event":"ignored"}`)}} {
		data, err := json.Marshal(message)
		if err != nil {
			t.Fatal(err)
		}
		frame, err := json.Marshal(chunk{Chunk: base64.StdEncoding.EncodeToString(data), Final: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := _writeFrame(&input, frame); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.receive(&input); err != io.EOF {
		t.Fatalf("receive: %v", err)
	}
	if len(a.queue) != 0 || len(b.queue) != 1 || string(b.queue[0]) != `{"event":"message"}` {
		t.Fatal("incorrect routing")
	}
}

func TestReceiveSplitChunks(t *testing.T) {
	var input bytes.Buffer
	sender := &host{output: &input}
	payload := json.RawMessage(`{"value":"` + strings.Repeat("x", chunkSize+1) + `"}`)
	if err := sender.send("a", payload); err != nil {
		t.Fatal(err)
	}
	c := &client{ready: make(chan struct{}, 1)}
	receiver := &host{clients: map[string]*client{"a": c}}
	if err := receiver.receive(&input); err != io.EOF {
		t.Fatal(err)
	}
	if len(c.queue) != 1 || !bytes.Equal(c.queue[0], payload) {
		t.Fatal("split payload was not routed intact")
	}
}

func TestFrameLimits(t *testing.T) {
	var input bytes.Buffer
	if err := _writeFrame(&input, []byte("abc")); err != nil {
		t.Fatal(err)
	}
	if _, err := _readFrame(&input, 2); err == nil {
		t.Fatal("oversized frame accepted")
	}
}

func TestNativeChunkWireAndRejection(t *testing.T) {
	var output bytes.Buffer
	h := &host{output: &output}
	if err := h.send("a", json.RawMessage(`{"x":1}`)); err != nil {
		t.Fatal(err)
	}
	frame, err := _readFrame(&output, maxNativeFrame)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"chunk":"` + base64.StdEncoding.EncodeToString([]byte(`{"clientId":"a","payload":{"x":1}}`)) + `","final":true}`
	if string(frame) != want {
		t.Fatalf("frame = %s, want %s", frame, want)
	}
	for _, frame := range []string{
		`{"chunk":"!","final":true}`,
		`{"chunk":"` + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("x"), chunkSize+1)) + `","final":true}`,
		`{"chunk":"` + base64.StdEncoding.EncodeToString([]byte(`{"clientId":"a","payload":[]}`)) + `","final":true}`,
	} {
		var input bytes.Buffer
		if err := _writeFrame(&input, []byte(frame)); err != nil {
			t.Fatal(err)
		}
		if err := h.receive(&input); err == nil || err == io.EOF {
			t.Fatalf("invalid frame accepted: %v", err)
		}
	}
	// 중복 필드는 마지막 값으로 해석한 뒤 base64를 검증한다.
	data := base64.StdEncoding.EncodeToString([]byte(`{"clientId":"missing","payload":{}}`))
	var input bytes.Buffer
	if err := _writeFrame(&input, []byte(`{"chunk":"!","chunk":"`+data+`","final":true}`)); err != nil {
		t.Fatal(err)
	}
	if err := h.receive(&input); err != io.EOF {
		t.Fatalf("duplicate field: %v", err)
	}
}

func BenchmarkNativeChunks(b *testing.B) {
	for _, size := range []int{256, chunkSize + 1} {
		payload := json.RawMessage(`{"value":"` + strings.Repeat("x", size) + `"}`)
		b.Run(fmt.Sprintf("send/%d", size), func(b *testing.B) {
			h := &host{output: io.Discard}
			b.ReportAllocs()
			for b.Loop() {
				if err := h.send("client", payload); err != nil {
					b.Fatal(err)
				}
			}
		})
		var frames bytes.Buffer
		h := &host{output: &frames}
		if err := h.send("client", payload); err != nil {
			b.Fatal(err)
		}
		wire := frames.Bytes()
		b.Run(fmt.Sprintf("receive/%d", size), func(b *testing.B) {
			h := &host{}
			b.ReportAllocs()
			for b.Loop() {
				if err := h.receive(bytes.NewReader(wire)); err != io.EOF {
					b.Fatal(err)
				}
			}
		})
	}
}
