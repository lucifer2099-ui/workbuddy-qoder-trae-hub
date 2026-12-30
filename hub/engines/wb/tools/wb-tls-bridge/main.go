// wb-tls-bridge — minimal Go/uTLS local CONNECT bridge for wb_upstream_pool.py.
//
// Protocol (matches hub/engines/wb/wb_upstream_pool.py):
//   1. Reads shared auth secret from first line of stdin.
//   2. Listens on 127.0.0.1:0 and prints "127.0.0.1:<port>\n" to stdout.
//   3. Accepts HTTP/1.1 CONNECT host:port with header X-WB-Bridge-Auth: <secret>
//      and optional X-WB-Upstream-Proxy: http://[user:pass@]host:port.
//   4. Dials upstream using uTLS (HelloChrome_Auto, full TLS cert verification),
//      replies HTTP/1.1 200 Connection Established, and pipes plaintext bytes.
package main

import (
	"bufio"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	utls "github.com/refraction-networking/utls"
)

func main() {
	stdinReader := bufio.NewReader(os.Stdin)
	secretLine, err := stdinReader.ReadString('\n')
	if err != nil && err != io.EOF {
		fmt.Fprintf(os.Stderr, "failed to read secret: %v\n", err)
		os.Exit(1)
	}
	secret := strings.TrimSpace(secretLine)
	if secret == "" {
		fmt.Fprintln(os.Stderr, "empty bridge secret")
		os.Exit(1)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(ln.Addr().String())
	_ = os.Stdout.Sync()

	for {
		conn, err := ln.Accept()
		if err != nil {
			continue
		}
		go handleConn(conn, secret)
	}
}

func dialUpstream(authority, proxyRaw string) (net.Conn, string, error) {
	host, port, err := net.SplitHostPort(authority)
	if err != nil || host == "" || port == "" {
		return nil, "", fmt.Errorf("invalid target")
	}
	d := net.Dialer{Timeout: 15 * time.Second}
	if proxyRaw == "" {
		tcp, err := d.Dial("tcp", authority)
		return tcp, host, err
	}
	pu, err := url.Parse(proxyRaw)
	if err != nil || pu.Host == "" {
		return nil, "", fmt.Errorf("invalid proxy")
	}
	tcp, err := d.Dial("tcp", pu.Host)
	if err != nil {
		return nil, "", err
	}
	req := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", authority, authority)
	if pu.User != nil {
		pass, _ := pu.User.Password()
		tok := base64.StdEncoding.EncodeToString([]byte(pu.User.Username() + ":" + pass))
		req += "Proxy-Authorization: Basic " + tok + "\r\n"
	}
	req += "\r\n"
	if _, err := tcp.Write([]byte(req)); err != nil {
		_ = tcp.Close()
		return nil, "", err
	}
	resp, err := http.ReadResponse(bufio.NewReader(tcp), &http.Request{Method: http.MethodConnect})
	if err != nil {
		_ = tcp.Close()
		return nil, "", err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		_ = tcp.Close()
		return nil, "", fmt.Errorf("proxy status %d", resp.StatusCode)
	}
	return tcp, host, nil
}

func handleConn(client net.Conn, secret string) {
	defer client.Close()
	_ = client.SetDeadline(time.Now().Add(30 * time.Second))
	req, err := http.ReadRequest(bufio.NewReader(client))
	if err != nil {
		return
	}
	if req.Method != http.MethodConnect {
		_, _ = io.WriteString(client, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
		return
	}
	got := req.Header.Get("X-WB-Bridge-Auth")
	if subtle.ConstantTimeCompare([]byte(got), []byte(secret)) != 1 {
		_, _ = io.WriteString(client, "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
		return
	}
	target := strings.TrimSpace(req.Host)
	if target == "" {
		target = strings.TrimSpace(req.RequestURI)
	}
	tcp, serverName, err := dialUpstream(target, strings.TrimSpace(req.Header.Get("X-WB-Upstream-Proxy")))
	if err != nil {
		_, _ = io.WriteString(client, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
		return
	}
	uconn := utls.UClient(tcp, &utls.Config{
		ServerName: serverName,
		NextProtos: []string{"http/1.1"},
	}, utls.HelloChrome_Auto)
	if err := uconn.Handshake(); err != nil {
		_ = tcp.Close()
		_, _ = io.WriteString(client, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
		return
	}
	defer uconn.Close()
	_ = client.SetDeadline(time.Time{})
	_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")

	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(uconn, client); done <- struct{}{} }()
	go func() { _, _ = io.Copy(client, uconn); done <- struct{}{} }()
	<-done
}
