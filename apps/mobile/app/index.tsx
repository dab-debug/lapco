import { View, Text, StyleSheet, ScrollView } from "react-native";
import { StatusBar } from "expo-status-bar";

const modules = ["Sales & invoices", "Inventory", "Deliveries", "Credit & payments", "Reports", "Team & permissions"];

export default function Home() {
  return <ScrollView style={styles.page} contentContainerStyle={styles.content}>
    <StatusBar style="auto" />
    <Text style={styles.eyebrow}>BUSINESS MANAGEMENT V3</Text>
    <Text style={styles.title}>Business overview</Text>
    <View style={styles.notice}><Text style={styles.noticeTitle}>Offline-first foundation</Text><Text style={styles.body}>The mobile app will save transactions locally first, then synchronise when a connection is available.</Text></View>
    {modules.map(item => <View key={item} style={styles.card}><Text style={styles.cardTitle}>{item}</Text><Text style={styles.body}>Module planned for the next implementation milestone.</Text></View>)}
  </ScrollView>;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#f4f6f4" },
  content: { padding: 20, paddingTop: 36, gap: 12 },
  eyebrow: { color: "#176b43", fontSize: 11, fontWeight: "800", letterSpacing: 1.5 },
  title: { color: "#17221b", fontSize: 30, fontWeight: "800", marginBottom: 8 },
  notice: { backgroundColor: "#e1f2e8", borderRadius: 14, padding: 17, marginBottom: 4 },
  noticeTitle: { color: "#145b38", fontSize: 16, fontWeight: "800", marginBottom: 6 },
  card: { backgroundColor: "#fff", borderWidth: 1, borderColor: "#dce5de", borderRadius: 14, padding: 17 },
  cardTitle: { color: "#17221b", fontSize: 16, fontWeight: "700" },
  body: { color: "#65736a", fontSize: 13, lineHeight: 19, marginTop: 5 }
});
