package golib

import M "github.com/sagernet/sing/common/metadata"

// FlowFilter attributes and filters an original TCP/UDP flow before forwarding.
// Protocol uses the IP protocol numbers 6 (TCP) and 17 (UDP).
type FlowFilter interface {
	Allow(protocol int32, sourceAddress string, sourcePort int32, destinationAddress string, destinationPort int32) bool
}

// TCPFlowFilter remains as a compatibility adapter for existing callers.
type TCPFlowFilter interface {
	Allow(sourceAddress string, sourcePort int32, destinationAddress string, destinationPort int32) bool
}

type flowFilterFunc func(protocol int32, sourceAddress string, sourcePort int32, destinationAddress string, destinationPort int32) bool

func (f flowFilterFunc) Allow(protocol int32, sourceAddress string, sourcePort int32, destinationAddress string, destinationPort int32) bool {
	return f(protocol, sourceAddress, sourcePort, destinationAddress, destinationPort)
}

type tcpFlowFilterAdapter struct{ inner TCPFlowFilter }

func (f tcpFlowFilterAdapter) Allow(_ int32, sourceAddress string, sourcePort int32, destinationAddress string, destinationPort int32) bool {
	return f.inner.Allow(sourceAddress, sourcePort, destinationAddress, destinationPort)
}

type flowFilterHolder struct{ filter FlowFilter }

// DNSObserver makes DNS visibility and policy decisions at the resolver boundary.
// Implementations must not infer an application when the original flow owner is unknown.
// Callbacks may run concurrently and must return promptly. Outcomes describe
// resolution (blocked, local, cache, resolved, error), not delivery to the app.
type DNSObserver interface {
	AllowDNS(protocol int32, sourceAddress string, sourcePort int32, destinationAddress string, destinationPort int32, domain string) bool
	OnDNSQuery(protocol int32, sourceAddress string, sourcePort int32, destinationAddress string, destinationPort int32, domain string, qtype int32, elapsedMillis int64, outcome string)
}

type dnsObserverHolder struct{ observer DNSObserver }

func (s *Session) SetDNSObserver(observer DNSObserver) {
	if observer == nil {
		s.dnsObserver.Store(nil)
		return
	}
	s.dnsObserver.Store(&dnsObserverHolder{observer: observer})
}

func (s *Session) allowDNS(protocol int32, source, destination M.Socksaddr, domain string) bool {
	holder := s.dnsObserver.Load()
	return holder == nil || holder.observer.AllowDNS(protocol, source.Addr.String(), int32(source.Port), destination.Addr.String(), int32(destination.Port), domain)
}

func (s *Session) recordDNSQuery(protocol int32, source, destination M.Socksaddr, domain string, qtype int32, elapsedMillis int64, outcome string) {
	if holder := s.dnsObserver.Load(); holder != nil {
		holder.observer.OnDNSQuery(protocol, source.Addr.String(), int32(source.Port), destination.Addr.String(), int32(destination.Port), domain, qtype, elapsedMillis, outcome)
	}
}

func (s *Session) SetFlowFilter(filter FlowFilter) {
	if filter == nil {
		s.flowFilter.Store(nil)
	} else {
		s.flowFilter.Store(&flowFilterHolder{filter: filter})
	}
}

func (s *Session) SetTCPFlowFilter(filter TCPFlowFilter) {
	if filter == nil {
		s.SetFlowFilter(nil)
		return
	}
	s.SetFlowFilter(tcpFlowFilterAdapter{inner: filter})
}

func (s *Session) allowFlow(protocol int32, source, destination M.Socksaddr) bool {
	holder := s.flowFilter.Load()
	return holder == nil || holder.filter.Allow(protocol, source.Addr.String(), int32(source.Port), destination.Addr.String(), int32(destination.Port))
}

func (s *Session) allowTCPFlow(source, destination M.Socksaddr) bool {
	return s.allowFlow(6, source, destination)
}

func (s *Session) allowUDPFlow(source, destination M.Socksaddr) bool {
	return s.allowFlow(17, source, destination)
}
