export const source = `local tickets = {}
for i = 1, #input.routes do
  local booking = book_flight(input.routes[i])
  tickets[i] = booking.ticket
end
return summarize_trip({ tickets = tickets })`;
export const input = {
  routes: [
    { from: "SFO", destination: "LAX" },
    { from: "LAX", destination: "SEA" },
  ],
};
