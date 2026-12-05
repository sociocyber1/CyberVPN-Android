package golib

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	M "github.com/sagernet/sing/common/metadata"
	"golang.org/x/net/dns/dnsmessage"
)

type observedDNSQuery struct {
	protocol                    int32
	source, destination, domain string
	sourcePort, destinationPort int32
	qtype                       int32
	elapsed                     int64
	outcome                     string
}

type testDNSObserver struct {
	allowed   atomic.Bool
	decisions chan observedDNSQuery
	queries   chan observedDNSQuery
}

func newTestDNSObserver() *testDNSObserver {
	o := &testDNSObserver{decisions: make(chan observedDNSQuery, 32), queries: make(chan observedDNSQuery, 32)}
	o.allowed.Store(true)
	return o
}

func (o *testDNSObserver) AllowDNS(protocol int32, source string, sourcePort int32, destination string, destinationPort int32, domain string) bool {
	o.decisions <- observedDNSQuery{protocol: protocol, source: source, sourcePort: sourcePort, destination: destination, destinationPort: destinationPort, domain: domain}
	return o.allowed.Load()
}

func (o *testDNSObserver) OnDNSQuery(protocol int32, source string, sourcePort int32, destination string, destinationPort int32, domain string, qtype int32, elapsed int64, outcome string) {
	o.queries <- observedDNSQuery{protocol, source, destination, domain, sourcePort, destinationPort, qtype, elapsed, outcome}
}

func nextObservedDNS(t *testing.T, events <-chan observedDNSQuery) observedDNSQuery {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(2 * time.Second):
		t.Fatal("DNS observer callback timed out")
		return observedDNSQuery{}
	}
}

// Exercise the real flow entrypoints so attribution comes from the original
// connection, never from the DNS upstream's protected/tunnel socket.
func observedDNSExchange(t *testing.T, h *tunHandler, protocol int32) func([]byte) []byte {
	t.Helper()
	source := M.ParseSocksaddr("172.19.0.1:40000")
	destination := M.ParseSocksaddr("8.8.8.8:53")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	var closeConn func()
	var exchange func([]byte) []byte
	if protocol == 17 {
		conn := newFakePacketConn()
		go h.NewPacketConnectionEx(ctx, conn, source, destination, func(err error) { done <- err })
		closeConn = func() { _ = conn.Close() }
		exchange = func(query []byte) []byte {
			t.Helper()
			conn.in <- fakePacket{query, destination}
			select {
			case response := <-conn.out:
				if response.addr != destination {
					t.Fatalf("DNS reply source = %s, want original destination %s", response.addr, destination)
				}
				return response.data
			case <-time.After(2 * time.Second):
				t.Fatal("UDP DNS reply timed out")
				return nil
			}
		}
	} else {
		conn, peer := net.Pipe()
		go h.NewConnectionEx(ctx, peer, source, destination, func(err error) { done <- err })
		closeConn = func() { _ = conn.Close(); _ = peer.Close() }
		exchange = func(query []byte) []byte {
			t.Helper()
			_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
			if err := writeDNSFrame(conn, query); err != nil {
				t.Fatal(err)
			}
			response, err := readDNSFrame(conn)
			if err != nil {
				t.Fatal(err)
			}
			return response
		}
	}
	t.Cleanup(func() {
		cancel()
		closeConn()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("DNS flow did not close")
		}
		h.session.dnsSchedulerMu.Lock()
		scheduler := h.session.dnsScheduler
		h.session.dnsSchedulerMu.Unlock()
		if scheduler != nil {
			scheduler.close()
		}
	})
	return exchange
}

func TestBuildRefused(t *testing.T) {
	for _, query := range [][]byte{dnsQuery("example.com"), withEDNS(dnsQuery("example.com"), 1232, true)} {
		original := append([]byte(nil), query...)
		response := buildRefused(query)
		var message dnsmessage.Message
		if err := message.Unpack(response); err != nil {
			t.Fatal(err)
		}
		if !message.Header.Response || message.Header.RCode != dnsmessage.RCodeRefused ||
			message.Header.ID != binary.BigEndian.Uint16(query[:2]) || len(message.Questions) != 1 {
			t.Fatalf("invalid REFUSED message: %+v", message)
		}
		if len(message.Answers)+len(message.Authorities)+len(message.Additionals) != 0 {
			t.Fatal("REFUSED must not leave dangling records or counts")
		}
		if !bytes.Equal(query, original) {
			t.Fatal("REFUSED mutated the original query")
		}
	}
	query := dnsQuery("example.com")
	for _, invalid := range [][]byte{nil, query[:10], query[:len(query)-2]} {
		if buildRefused(invalid) != nil {
			t.Fatal("REFUSED accepted a malformed query")
		}
	}
}

func TestDNSObserverOutcomes(t *testing.T) {
	for _, protocol := range []int32{6, 17} {
		for _, outcome := range []string{"blocked", "local", "cache", "resolved", "error", "direct_unavailable", "queue_rejected"} {
			t.Run(fmt.Sprintf("%d/%s", protocol, outcome), func(t *testing.T) {
				stub := &stubResolver{name: "stub", reply: func(query []byte) ([]byte, error) {
					if outcome == "error" {
						return nil, io.ErrUnexpectedEOF
					}
					return dnsResponseFor(query, 60, [4]byte{203, 0, 113, 7}), nil
				}}
				h := testHandler(t, stub)
				observer := newTestDNSObserver()
				h.session.SetDNSObserver(observer)
				query := dnsQuery("ExAmPlE.com")
				want := outcome
				wantRCODE := byte(0)
				wantCalls := int32(0)
				switch outcome {
				case "blocked":
					observer.allowed.Store(false)
					wantRCODE = 5
				case "local":
					h.ipv6Enabled = false
					query = aaaaQuery("ExAmPlE.com")
				case "cache":
					if _, err := h.session.dnsCache.resolve(context.Background(), h.dns, query, func(int, int) {}); err != nil {
						t.Fatal(err)
					}
					wantCalls = 1
				case "resolved":
					wantCalls = 1
				case "error":
					wantRCODE = 2
					wantCalls = 1
				case "direct_unavailable":
					h.dnsPolicy, _ = newDNSPolicy([]directDomainRule{{ID: "direct", Name: "example.com"}}, "enabled")
					want, wantRCODE = "error", 2
				case "queue_rejected":
					h.session.dnsScheduler = newDNSScheduler(1, 1)
					h.session.dnsScheduler.close()
					want, wantRCODE = "error", 2
				}
				exchange := observedDNSExchange(t, h, protocol)
				response := exchange(query)
				if response[3]&0x0f != wantRCODE {
					t.Fatalf("RCODE = %d, want %d", response[3]&0x0f, wantRCODE)
				}
				decision := nextObservedDNS(t, observer.decisions)
				event := nextObservedDNS(t, observer.queries)
				qtype, _ := dnsQuestionType(query)
				if event.protocol != protocol || event.source != "172.19.0.1" || event.sourcePort != 40000 ||
					event.destination != "8.8.8.8" || event.destinationPort != 53 || event.domain != "example.com" ||
					event.qtype != int32(qtype) || event.elapsed < 0 || event.outcome != want {
					t.Fatalf("event = %+v, want original flow and outcome %q", event, want)
				}
				if decision.protocol != event.protocol || decision.source != event.source || decision.sourcePort != event.sourcePort ||
					decision.destination != event.destination || decision.destinationPort != event.destinationPort || decision.domain != event.domain {
					t.Fatalf("policy attribution = %+v differs from event %+v", decision, event)
				}
				if stub.calls.Load() != wantCalls {
					t.Fatalf("upstream calls = %d, want %d", stub.calls.Load(), wantCalls)
				}
				if len(observer.queries) != 0 || len(observer.decisions) != 0 {
					t.Fatal("query generated duplicate observer callbacks")
				}
			})
		}
	}
}

func TestDNSObserverRechecksPolicyBeforeCachedAnswer(t *testing.T) {
	for _, protocol := range []int32{6, 17} {
		t.Run(fmt.Sprint(protocol), func(t *testing.T) {
			stub := &stubResolver{name: "stub", reply: func(query []byte) ([]byte, error) {
				return dnsResponseFor(query, 60, [4]byte{203, 0, 113, 7}), nil
			}}
			h := testHandler(t, stub)
			observer := newTestDNSObserver()
			h.session.SetDNSObserver(observer)
			exchange := observedDNSExchange(t, h, protocol)
			query := dnsQuery("example.com")
			_ = exchange(query)
			if nextObservedDNS(t, observer.queries).outcome != "resolved" {
				t.Fatal("first query was not resolved")
			}
			observer.allowed.Store(false)
			if response := exchange(query); response[3]&0x0f != 5 {
				t.Fatal("cached answer escaped the updated DNS policy")
			}
			if nextObservedDNS(t, observer.queries).outcome != "blocked" || stub.calls.Load() != 1 {
				t.Fatal("blocked cache hit reached upstream or reported the wrong outcome")
			}
		})
	}
}

func TestDNSObserverPreservesDirectRouteLeaseAndTrafficAccounting(t *testing.T) {
	for _, protocol := range []int32{6, 17} {
		t.Run(fmt.Sprint(protocol), func(t *testing.T) {
			remote := &stubResolver{name: "remote", reply: echoAnswer([4]byte{198, 51, 100, 1})}
			direct := &stubResolver{name: "direct", reply: func(query []byte) ([]byte, error) {
				return dnsResponseFor(query, 60, [4]byte{203, 0, 113, 7}), nil
			}}
			h := testHandler(t, remote)
			h.directDNS = &dnsUpstream{ident: "direct", resolvers: []dnsResolver{direct}}
			h.dnsPolicy, _ = newDNSPolicy([]directDomainRule{{ID: "domain-1", Name: "example.com"}}, "enabled")
			h.session.domainIPs = newDomainAddressRegistry(8)
			observer := newTestDNSObserver()
			observer.allowed.Store(false)
			h.session.SetDNSObserver(observer)
			exchange := observedDNSExchange(t, h, protocol)
			query := dnsQuery("example.com")
			address := netip.MustParseAddr("203.0.113.7")
			_ = exchange(query)
			if nextObservedDNS(t, observer.queries).outcome != "blocked" || direct.calls.Load() != 0 || h.session.domainIPs.hasAnyOwner(address, time.Now()) {
				t.Fatal("blocked Direct DNS admitted a lease or reached its resolver")
			}
			observer.allowed.Store(true)
			_ = exchange(query)
			if !h.session.domainIPs.hasRule("domain-1", address, time.Now()) {
				t.Fatal("Direct response was written before its route lease")
			}
			if nextObservedDNS(t, observer.queries).outcome != "resolved" {
				t.Fatal("Direct resolution was not observed")
			}
			_ = exchange(query)
			if nextObservedDNS(t, observer.queries).outcome != "cache" {
				t.Fatal("fresh Direct lease did not permit the cached response")
			}
			if direct.calls.Load() != 1 || remote.calls.Load() != 0 || h.session.GetTxBytes() != 0 || h.session.GetRxBytes() != 0 {
				t.Fatal("Direct DNS regressed resolver selection or tunnel traffic accounting")
			}
		})
	}
}

func TestDNSObserverCanBeClearedWithoutChangingDefaultPolicy(t *testing.T) {
	session := &Session{}
	observer := newTestDNSObserver()
	observer.allowed.Store(false)
	session.SetDNSObserver(observer)
	source := M.ParseSocksaddr("172.19.0.1:40000")
	destination := M.ParseSocksaddr("8.8.8.8:53")
	if session.allowDNS(17, source, destination, "example.com") {
		t.Fatal("configured observer was ignored")
	}
	session.SetDNSObserver(nil)
	if !session.allowDNS(17, source, destination, "example.com") {
		t.Fatal("clearing the observer changed default DNS behavior")
	}
	session.recordDNSQuery(17, source, destination, "example.com", 1, 0, "resolved")
	if len(observer.queries) != 0 {
		t.Fatal("cleared observer still received a query")
	}
}
