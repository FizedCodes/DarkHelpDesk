package tunnel

import (
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

type Forward struct {
	RemotePort int
	LocalHost  string
	LocalPort  int
}

type Options struct {
	Host       string
	Port       int
	User       string
	PrivatePEM string
	HostKeyPin string
	Forwards   []Forward
	Timeout    time.Duration
}

type Session struct {
	client    *ssh.Client
	listeners []net.Listener
	closed    chan struct{}
	once      sync.Once
}

func ParseHostKeyPin(pin string) (ssh.PublicKey, error) {
	pin = strings.TrimSpace(pin)
	if pin == "" {
		return nil, fmt.Errorf("empty host key pin")
	}
	if !strings.Contains(pin, " ") {
		return nil, fmt.Errorf("host key pin must be an OpenSSH public key line")
	}
	key, _, _, _, err := ssh.ParseAuthorizedKey([]byte(pin))
	if err != nil {
		return nil, fmt.Errorf("parse host key pin: %w", err)
	}
	return key, nil
}

func HostKeyCallback(pin string) (ssh.HostKeyCallback, error) {
	want, err := ParseHostKeyPin(pin)
	if err != nil {
		return nil, err
	}
	wantBytes := want.Marshal()
	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		if subtleEqual(wantBytes, key.Marshal()) {
			return nil
		}
		return fmt.Errorf("lab host key mismatch for %s (%s)", hostname, remote)
	}, nil
}

func subtleEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	var v byte
	for i := range a {
		v |= a[i] ^ b[i]
	}
	return v == 0
}

func Dial(opts Options) (*Session, error) {
	signer, err := ssh.ParsePrivateKey([]byte(opts.PrivatePEM))
	if err != nil {
		return nil, fmt.Errorf("parse private key: %w", err)
	}
	cb, err := HostKeyCallback(opts.HostKeyPin)
	if err != nil {
		return nil, err
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	cfg := &ssh.ClientConfig{
		User:            opts.User,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(signer)},
		HostKeyCallback: cb,
		Timeout:         timeout,
	}
	addr := net.JoinHostPort(opts.Host, fmt.Sprintf("%d", opts.Port))
	client, err := ssh.Dial("tcp", addr, cfg)
	if err != nil {
		return nil, err
	}
	session := &Session{client: client, closed: make(chan struct{})}
	for _, fwd := range opts.Forwards {
		if fwd.RemotePort <= 0 || fwd.LocalPort <= 0 {
			continue
		}
		ln, err := client.Listen("tcp", net.JoinHostPort("127.0.0.1", fmt.Sprintf("%d", fwd.RemotePort)))
		if err != nil {
			session.Close()
			return nil, fmt.Errorf("reverse listen 127.0.0.1:%d: %w", fwd.RemotePort, err)
		}
		session.listeners = append(session.listeners, ln)
		localHost := fwd.LocalHost
		if localHost == "" {
			localHost = "127.0.0.1"
		}
		go acceptLoop(ln, localHost, fwd.LocalPort, session.closed)
	}
	go session.keepalive()
	return session, nil
}

func acceptLoop(ln net.Listener, localHost string, localPort int, closed <-chan struct{}) {
	for {
		remote, err := ln.Accept()
		if err != nil {
			select {
			case <-closed:
				return
			default:
				return
			}
		}
		go pipeLocal(remote, localHost, localPort)
	}
}

func pipeLocal(remote net.Conn, localHost string, localPort int) {
	defer remote.Close()
	local, err := net.DialTimeout("tcp", net.JoinHostPort(localHost, fmt.Sprintf("%d", localPort)), 10*time.Second)
	if err != nil {
		return
	}
	defer local.Close()
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(local, remote); done <- struct{}{} }()
	go func() { _, _ = io.Copy(remote, local); done <- struct{}{} }()
	<-done
}

func (s *Session) keepalive() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-s.closed:
			return
		case <-ticker.C:
			_, _, err := s.client.SendRequest("keepalive@darkhelpdesk", true, nil)
			if err != nil {
				s.Close()
				return
			}
		}
	}
}

func (s *Session) Alive() bool {
	if s == nil || s.client == nil {
		return false
	}
	select {
	case <-s.closed:
		return false
	default:
		return true
	}
}

func (s *Session) Wait() {
	if s == nil {
		return
	}
	_ = s.client.Wait()
	s.Close()
}

func (s *Session) Close() {
	if s == nil {
		return
	}
	s.once.Do(func() {
		close(s.closed)
		for _, ln := range s.listeners {
			_ = ln.Close()
		}
		if s.client != nil {
			_ = s.client.Close()
		}
	})
}
